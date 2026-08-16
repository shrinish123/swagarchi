import { describe, expect, it } from 'vitest';
import { shoppingTools } from '../src/kitchen/shopping.js';
import type { SwiggyCall } from '../src/agent.js';

/**
 * Trimmed from a live `search_products` on 2026-08-17.
 *
 * The shape is the whole point of this test. The sellable thing is the
 * *variation*, not the product, and the price is a nested object — a first
 * implementation looked for a scalar price, matched nothing, and had the agent
 * report every ingredient as unavailable. That reads exactly like a true answer,
 * which is what made it dangerous rather than merely wrong.
 */
const ONION = {
  nextOffset: '1',
  products: [
    {
      displayName: 'Onion (Pyaaz)',
      brand: 'Fruits & Vegetables Category',
      inStock: true,
      variations: [
        {
          spinId: 'FG8WDTXSUN',
          skuId: 'SGISV525DI',
          quantityDescription: '1 kg',
          displayName: 'Onion (Pyaaz)',
          price: { mrp: 58, offerPrice: 40, unitLevelPrice: '4/100 g' },
          isInStockAndAvailable: true,
        },
        {
          spinId: 'ORGANIC1',
          quantityDescription: '1 kg',
          displayName: 'Organic Onion',
          price: { mrp: 80, offerPrice: 65 },
          isInStockAndAvailable: true,
        },
      ],
    },
  ],
};

const tool = (call: SwiggyCall) => shoppingTools(call)[0]!;
const ok = (data: unknown) => Promise.resolve({ ok: true as const, data });

describe('instamart_price_many', () => {
  it('reads the variation, not the product, and the nested price', async () => {
    const out = await tool(() => ok(ONION) as never).run({
      queries: ['onion'],
      addressId: 'addr1',
    });
    expect(out).toContain('Onion (Pyaaz) (1 kg) ₹40');
    expect(out).toContain('id=FG8WDTXSUN');
  });

  it('puts the cheapest first, because they asked for onions not brands', async () => {
    const out = String(await tool(() => ok(ONION) as never).run({ queries: ['onion'], addressId: 'a' }));
    expect(out.indexOf('₹40')).toBeLessThan(out.indexOf('₹65'));
  });

  it('runs every query, so a basket is one step', async () => {
    const seen: string[] = [];
    const call: SwiggyCall = (_d, _t, args) => {
      seen.push(String((args as { query: string }).query));
      return ok(ONION) as never;
    };
    await tool(call).run({ queries: ['onion', 'garlic', 'ginger', 'carrot'], addressId: 'a' });
    expect(seen).toEqual(['onion', 'garlic', 'ginger', 'carrot']);
  });

  it('says NOT FOUND rather than letting a miss look like a result', async () => {
    const out = await tool(() => ok({ products: [] }) as never).run({
      queries: ['dragonfruit'],
      addressId: 'a',
    });
    expect(out).toMatch(/dragonfruit: NOT FOUND/);
    expect(out).toMatch(/do not substitute/);
  });

  it('reports a failed search as a failure, not as an empty shelf', async () => {
    const call: SwiggyCall = () =>
      Promise.resolve({ ok: false, error: { message: 'upstream timeout', retriable: true } }) as never;
    const out = await tool(call).run({ queries: ['onion'], addressId: 'a' });
    expect(out).toMatch(/search failed/);
    expect(out).not.toMatch(/NOT FOUND/);
  });

  it('marks an out-of-stock variation instead of hiding it', async () => {
    const gone = {
      products: [
        {
          displayName: 'Soy Sauce',
          inStock: true,
          variations: [
            {
              spinId: 'S1',
              quantityDescription: '200 g',
              displayName: 'Soy Sauce',
              price: { mrp: 60, offerPrice: 49 },
              isInStockAndAvailable: false,
            },
          ],
        },
      ],
    };
    const out = await tool(() => ok(gone) as never).run({ queries: ['soy sauce'], addressId: 'a' });
    expect(out).toContain('[OUT OF STOCK]');
  });

  it('refuses a basket larger than it should send at once', async () => {
    const many = Array.from({ length: 21 }, (_, i) => `item${i}`);
    const out = await tool(() => ok(ONION) as never).run({ queries: many, addressId: 'a' });
    expect(out).toMatch(/Rejected/);
  });
});
