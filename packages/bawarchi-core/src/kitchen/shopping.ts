import { z } from 'zod';
import type { SwiggyCall } from '../agent.js';
import type { LocalTool } from '../tools.js';

/**
 * Pricing a whole basket in one call.
 *
 * A recipe basket is one search per ingredient, and the loop spends one model
 * turn on each: fifteen ingredients is fifteen round trips to the model, which
 * measured at just over three minutes of somebody watching a typing indicator.
 * The Swiggy calls were fifteen seconds of that. Everything else was the agent
 * asking itself what to do next, fifteen times.
 *
 * The prompt asked it to issue the searches together and it would not do so
 * reliably — so the shape of the tool now makes it the only option. One call,
 * a list of queries, run concurrently.
 *
 * It deliberately returns **only what a shopping decision needs** — name, pack,
 * price, id, whether it is in stock — and at most a few candidates each.
 * Handing back whole product payloads for fifteen queries would spend on
 * context what it saved on turns.
 */

const schema = z.object({
  queries: z.array(z.string().min(1).max(80)).min(1).max(20),
  addressId: z.string().min(1),
  perQuery: z.number().int().min(1).max(5).optional(),
});

/** Concurrency against Swiggy. Their limit is 70/min/user; this stays well under. */
const CONCURRENCY = 5;

export function shoppingTools(call: SwiggyCall): LocalTool[] {
  return [
    {
      definition: {
        name: 'instamart_price_many',
        description: [
          'Price several grocery items at once. Use this instead of calling',
          'instamart__search_products one item at a time — it runs every search',
          'together, so a fifteen-item basket costs one step instead of fifteen.',
          '',
          'Give it the plain shopping words: "onion", "soy sauce", "green chilli".',
          'It returns the cheapest few matches for each with pack size, price and',
          'the id you need for instamart__update_cart.',
          '',
          'Anything it could not find comes back marked so, and you tell the',
          'household rather than substituting something else.',
        ].join('\n'),
        inputSchema: {
          type: 'object',
          properties: {
            queries: {
              type: 'array',
              description: 'One plain shopping term per item. Up to 20.',
              items: { type: 'string' },
            },
            addressId: {
              type: 'string',
              description: 'Instamart address id, from instamart__get_addresses.',
            },
            perQuery: {
              type: 'number',
              description: 'Candidates per item. Defaults to 3.',
            },
          },
          required: ['queries', 'addressId'],
          additionalProperties: false,
        },
      },
      run: async (raw) => {
        const parsed = schema.safeParse(raw);
        if (!parsed.success) {
          return `Rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`;
        }
        const { queries, addressId } = parsed.data;
        const perQuery = parsed.data.perQuery ?? 3;

        const lines: string[] = [];
        for (let i = 0; i < queries.length; i += CONCURRENCY) {
          const slice = queries.slice(i, i + CONCURRENCY);
          const results = await Promise.all(
            slice.map(async (query) => {
              const result = await call('instamart', 'search_products', { query, addressId });
              return { query, result };
            }),
          );
          for (const { query, result } of results) {
            if (!result.ok) {
              lines.push(`${query}: search failed — ${result.error.message.slice(0, 80)}`);
              continue;
            }
            const products = productsFrom(result.data).slice(0, perQuery);
            if (products.length === 0) {
              lines.push(`${query}: NOT FOUND — tell the household, do not substitute`);
              continue;
            }
            lines.push(
              `${query}:\n` +
                products
                  .map(
                    (p) =>
                      `  - ${p.name}${p.variant ? ` (${p.variant})` : ''} ₹${p.price}` +
                      ` id=${p.id}${p.inStock ? '' : ' [OUT OF STOCK]'}`,
                  )
                  .join('\n'),
            );
          }
        }
        return lines.join('\n');
      },
    },
  ];
}

interface Candidate {
  name: string;
  variant: string | undefined;
  price: number | string;
  id: string;
  inStock: boolean;
}

/**
 * Pull the few fields a decision needs out of a search response.
 *
 * Measured, because guessing cost a whole run: the sellable thing is the
 * **variation**, not the product, and the price is a nested object rather than
 * a number:
 *
 *   products[] { displayName, inStock,
 *     variations[] { spinId, quantityDescription, price: { mrp, offerPrice },
 *                    isInStockAndAvailable } }
 *
 * A first attempt walked the tree for anything carrying an id, a name and a
 * scalar price. It found nothing at all, and the agent reported every single
 * ingredient as unavailable — a wrong answer that reads exactly like a real
 * one, since "Instamart doesn't stock it" is perfectly plausible.
 */
function productsFrom(payload: unknown): Candidate[] {
  const root = asRecord(payload);
  const products = Array.isArray(root?.['products']) ? root['products'] : [];
  const found: Candidate[] = [];

  for (const entry of products) {
    const product = asRecord(entry);
    if (!product) continue;
    const productName = firstString(product['displayName'], product['name']);
    const variations = Array.isArray(product['variations']) ? product['variations'] : [];

    for (const raw of variations) {
      const variation = asRecord(raw);
      if (!variation) continue;
      const id = firstString(variation['spinId'], variation['skuId']);
      const name = firstString(variation['displayName'], productName);
      const price = asRecord(variation['price']);
      const amount = price?.['offerPrice'] ?? price?.['mrp'];
      if (!id || !name || typeof amount !== 'number') continue;

      found.push({
        name,
        variant: firstString(variation['quantityDescription']),
        price: amount,
        id,
        // `isInStockAndAvailable` is the authority; `inStock` is a boolean here
        // and a number elsewhere in the same API, so it is only a fallback.
        inStock:
          variation['isInStockAndAvailable'] !== false &&
          product['inStock'] !== false &&
          product['inStock'] !== 0,
      });
    }
  }

  // Cheapest first, in stock first: they asked for ingredients, not brands.
  return found.sort((a, b) => {
    if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
    return Number(a.price) - Number(b.price);
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}
