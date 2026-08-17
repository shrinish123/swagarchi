import { z } from 'zod';
import { currentActor } from '../actor-scope.js';
import type { PantryItemRow } from '../db/schema.js';
import { formatPaise } from '../proposal.js';
import type { LocalTool } from '../tools.js';
import { instamartCartToSnapshot } from '../cart.js';
import type { SwiggyCall } from '../agent.js';
import { compareCookVsOrder, comparisonTable } from './arbitrage.js';
import { fetchPage } from './fetch-page.js';
import type { FetchPageOptions } from './fetch-page.js';
import { describePlan, planRecipe } from './recipe.js';
import { describeSettlement, settle } from '../group/settle.js';
import { splitAcrossCap } from '../group/split.js';
import type { MemberBasket } from '../group/split.js';
import type { CartLineSnapshot } from '../proposal.js';

/**
 * Phase 3's showpieces, as tools.
 *
 * Each of these is a calculation the model must not do in its head. Not because
 * it cannot — it can do all of them approximately — but because approximately
 * is the wrong mode for money. A settlement that is three paise out, a split
 * that puts someone's main in a different order from their drink, an arbitrage
 * that counts the dal already in the cupboard: each is a plausible answer, and
 * a plausible wrong answer is the one a person acts on.
 *
 * So the arithmetic lives in tested modules and the model calls them. What the
 * model keeps is the part it is genuinely better at: reading an ingredient list
 * out of a badly-written recipe page, deciding what "for four" means, choosing
 * which of two paneer brands is the sensible one.
 */

export interface KitchenStore {
  pantryFor(userId: string): PantryItemRow[];
}

const ingredientSchema = z.object({
  name: z.string().min(1).max(80),
  quantity: z.string().max(40).optional(),
  unit: z.string().max(20).optional(),
});

/**
 * Both sides must be *priced*, not merely present.
 *
 * `nonnegative()` accepted zero, and the model duly called this with
 * ingredientsRupees: 0 and orderRupees: 0 after asking the household two
 * questions and pricing nothing. The tool answered honestly — ₹0 against ₹0 is
 * indeed "almost barabar" — and the household was told cooking and ordering
 * cost the same.
 *
 * A comparison of two zeroes is not a cheap comparison, it is the absence of
 * one, and it is indistinguishable from a real answer once phrased. So the
 * floor is positive: a rupee is implausible but honest, zero is a missing step
 * wearing the costume of a result.
 */
const compareSchema = z.object({
  ingredientsRupees: z.number().positive().max(1_000_000),
  servings: z.number().int().positive().max(100),
  cookMinutes: z.number().int().nonnegative().max(1_440).optional(),
  orderRupees: z.number().positive().max(1_000_000),
  orderServings: z.number().int().positive().max(100).optional(),
  orderMinutes: z.number().int().nonnegative().max(1_440).optional(),
  pantryCreditRupees: z.number().nonnegative().max(1_000_000).optional(),
});

const memberItemSchema = z.object({
  member: z.string().min(1).max(40),
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        rupees: z.number().nonnegative().max(100_000),
        quantity: z.number().int().positive().max(50).optional(),
      }),
    )
    .min(1),
});

const settleSchema = z.object({
  members: z
    .array(z.object({ member: z.string().min(1).max(40), rupees: z.number().nonnegative() }))
    .min(2),
  chargedRupees: z.number().nonnegative().max(1_000_000),
  payer: z.string().min(1).max(40),
});

export interface KitchenToolOptions {
  store: KitchenStore;
  /** Injected so tests need no network. */
  fetchOptions?: FetchPageOptions;
  /**
   * Swiggy, so the arbitrage can read the cart total itself.
   *
   * Without it the tool takes the household's grocery bill as a number the
   * model typed, and the model got it wrong: a ₹457 basket was compared as
   * ₹192 a plate. That figure passed the grounding check, because the tool
   * echoes its inputs and the number therefore did appear in a tool result —
   * the check proves provenance, not arithmetic. So the number stops being an
   * input the model can be wrong about.
   */
  call?: SwiggyCall;
}

/**
 * Whether the text carries measured amounts, i.e. plausibly a recipe.
 *
 * Two matches, not one: a stray "5 min" or a "2024" in a footer should not make
 * a page of nothing look like an ingredient list. Deliberately a weak signal
 * used only to warn — a caption that names ingredients without amounts is still
 * worth reading, so the text is handed over either way.
 */
export function hasQuantities(text: string): boolean {
  const units =
    /(?:\d+(?:[.,]\d+)?|\d+\s*\/\s*\d+|[\u00bc-\u00be\u2150-\u215e])\s*(?:g|gm|gms|gram|grams|kg|ml|l|litre|liter|cup|cups|tsp|tbsp|teaspoon|tablespoon|katori|piece|pieces|pcs|clove|cloves|pinch)\b/gi;
  return (text.match(units) ?? []).length >= 2;
}

export function kitchenTools(options: KitchenToolOptions): LocalTool[] {
  const { store } = options;
  const actor = (): string => {
    const userId = currentActor();
    if (!userId) throw new Error('kitchen tools called with no actor in scope');
    return userId;
  };

  return [
    {
      definition: {
        name: 'recipe_read',
        description:
          'Fetch a recipe page the user linked and return its text, so you can read the ' +
          'ingredient list out of it. Only for links the user actually sent. If it fails, ' +
          'ask them to paste the ingredients instead rather than trying another URL.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The http(s) link the user sent, unchanged.' },
          },
          required: ['url'],
          additionalProperties: false,
        },
      },
      run: async (raw) => {
        const parsed = z.object({ url: z.string().min(1).max(2_000) }).safeParse(raw);
        if (!parsed.success) return 'Rejected: a url is required.';
        const result = await fetchPage(parsed.data.url, options.fetchOptions ?? {});
        if (!result.ok) {
          return `Could not read that link: ${result.reason}. Ask the user to paste the ingredients.`;
        }
        const note = result.truncated ? '\n\n[page truncated]' : '';

        // A fetch that succeeds and carries no recipe is the dangerous case,
        // because it is indistinguishable from one that worked. A reel captioned
        // "full recipe in the video 🔥" returns 200 and reads like content, and
        // the model goes on to invent an ingredient list believing it read one.
        // Naming the absence is the only thing that stops that.
        if (!hasQuantities(result.text)) {
          return (
            `That page loaded, but there are no quantities anywhere in it — probably a ` +
            `video whose recipe is only spoken, or a page that keeps its recipe behind a ` +
            `login. The text is below; read it before you answer, because it may still ` +
            `name the ingredients even with no amounts.\n\n` +
            `Do NOT turn this into an ingredient list and present it as the one from the ` +
            `link. Say what you could actually see, then either offer your own version of ` +
            `the dish for them to check, or ask them to paste the recipe.\n\n` +
            `What was on the page:\n${result.text.slice(0, 2_000)}${note}`
          );
        }

        return `${result.text.slice(0, 20_000)}${note}`;
      },
    },

    {
      definition: {
        name: 'recipe_plan',
        description:
          'Given the ingredients of a recipe, work out what actually needs buying once ' +
          "the household's pantry is taken off. Call this before building a grocery cart " +
          'from a recipe — it is the difference between a useful basket and one full of ' +
          'things they already have.',
        inputSchema: {
          type: 'object',
          properties: {
            ingredients: {
              type: 'array',
              description: 'Every ingredient the recipe calls for.',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'Ingredient name, e.g. "toor dal".' },
                  quantity: { type: 'string', description: 'Amount as written, e.g. "1.5" or "a pinch".' },
                  unit: { type: 'string', description: 'Unit as written, e.g. "cups", "kg".' },
                },
                required: ['name'],
                additionalProperties: false,
              },
            },
          },
          required: ['ingredients'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = z
          .object({ ingredients: z.array(ingredientSchema).min(1).max(60) })
          .safeParse(raw);
        if (!parsed.success) return 'Rejected: ingredients must be a non-empty list of names.';
        const plan = planRecipe(parsed.data.ingredients, store.pantryFor(actor()));
        return describePlan(plan);
      },
    },

    {
      definition: {
        name: 'compare_cook_vs_order',
        description:
          'Compare cooking a dish against ordering it. Give the cost of the ingredients ' +
          'you would actually have to buy, how many portions they make, and what the ' +
          'delivered version costs. Prices in rupees. Use this rather than doing the sums ' +
          'yourself — it divides the shopping across the portions it makes and leaves out ' +
          'anything already in the pantry, which are the two things that get this wrong.',
        inputSchema: {
          type: 'object',
          properties: {
            ingredientsRupees: { type: 'number', description: 'Cost of ingredients that must be bought.' },
            servings: { type: 'number', description: 'Portions those ingredients make.' },
            cookMinutes: { type: 'number', description: 'Rough hands-on plus waiting time.' },
            orderRupees: { type: 'number', description: 'Delivered total, after fees and any coupon.' },
            orderServings: { type: 'number', description: 'Portions the order feeds. Defaults to 1.' },
            orderMinutes: { type: 'number', description: 'Quoted delivery time.' },
            pantryCreditRupees: {
              type: 'number',
              description: 'What the already-owned ingredients would have cost. Reported, not charged.',
            },
          },
          required: ['ingredientsRupees', 'servings', 'orderRupees'],
          additionalProperties: false,
        },
      },
      run: async (raw) => {
        const parsed = compareSchema.safeParse(raw);
        if (!parsed.success) {
          const zeroed = parsed.error.issues.some(
            (i) => i.path[0] === 'ingredientsRupees' || i.path[0] === 'orderRupees',
          );
          if (zeroed) {
            return (
              'Rejected: both sides need a real price, and at least one of yours was zero. ' +
              'Price the ingredients with instamart__search_products and the delivered dish ' +
              'with the Food tools, then call this again with what they returned. Do not ' +
              'report a comparison you have not actually made.'
            );
          }
          return `Rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`;
        }
        const d = parsed.data;

        // The cart is the authority on what the ingredients cost. If one exists
        // and disagrees with what was passed, the cart wins and the correction
        // is stated — silently substituting would leave the household holding
        // two different totals with no idea which is real.
        let ingredientsPaise = Math.round(d.ingredientsRupees * 100);
        let corrected: string | undefined;
        if (options.call) {
          const read = await options.call('instamart', 'get_cart', {});
          const cart = read.ok ? instamartCartToSnapshot(read.data) : undefined;
          if (cart && cart.totalPaise > 0 && cart.totalPaise !== ingredientsPaise) {
            corrected =
              `Used the cart's own total, ${formatPaise(cart.totalPaise)}, not the ` +
              `${formatPaise(ingredientsPaise)} you passed.`;
            ingredientsPaise = cart.totalPaise;
          }
        }

        const result = compareCookVsOrder(
          {
            ingredientsPaise,
            servings: d.servings,
            ...(d.cookMinutes !== undefined ? { minutes: d.cookMinutes } : {}),
            ...(d.pantryCreditRupees !== undefined
              ? { pantryCreditPaise: Math.round(d.pantryCreditRupees * 100) }
              : {}),
          },
          {
            totalPaise: Math.round(d.orderRupees * 100),
            servings: d.orderServings ?? 1,
            ...(d.orderMinutes !== undefined ? { minutes: d.orderMinutes } : {}),
          },
        );
        return [
          corrected ?? '',
          `Verdict: ${result.verdict}`,
          // Handed to the model already formatted, so the numbers reach the
          // household aligned rather than dissolved back into a sentence.
          'Send this table to the household exactly as written, then your one line:',
          comparisonTable(result),
          result.summary,
          result.pantryNote ?? '',
          '',
          'Give the household the saving and the time and let them decide — do not tell ' +
            'them what their evening is worth.',
        ]
          .filter(Boolean)
          .join('\n');
      },
    },

    {
      definition: {
        name: 'group_plan',
        description:
          'Work out how a group order has to be placed. Swiggy will not take a Food order ' +
          'over ₹1000, so a big group becomes several orders. This packs each person into ' +
          'as few orders as possible, keeping everything one person ordered together. ' +
          'Call it once you know who wants what and what it costs.',
        inputSchema: {
          type: 'object',
          properties: {
            members: {
              type: 'array',
              description: 'One entry per person, with everything they asked for.',
              items: {
                type: 'object',
                properties: {
                  member: { type: 'string', description: 'Their name as used in the thread.' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        rupees: { type: 'number', description: 'Line total in rupees.' },
                        quantity: { type: 'number' },
                      },
                      required: ['name', 'rupees'],
                      additionalProperties: false,
                    },
                  },
                },
                required: ['member', 'items'],
                additionalProperties: false,
              },
            },
          },
          required: ['members'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = z
          .object({ members: z.array(memberItemSchema).min(1).max(30) })
          .safeParse(raw);
        if (!parsed.success) return 'Rejected: members must each have a name and at least one item.';

        const baskets: MemberBasket[] = parsed.data.members.map((entry) => {
          const lines: CartLineSnapshot[] = entry.items.map((item, index) => ({
            id: `${entry.member}:${index}`,
            name: item.name,
            quantity: item.quantity ?? 1,
            linePaise: Math.round(item.rupees * 100),
          }));
          return {
            member: entry.member,
            lines,
            subtotalPaise: lines.reduce((sum, line) => sum + line.linePaise, 0),
          };
        });

        const result = splitAcrossCap(baskets);
        if (!result.ok) {
          return (
            `Cannot place this: ${result.member} alone comes to ${formatPaise(result.subtotalPaise)}, ` +
            'and one Food order has to stay under ₹1000. Tell them, and ask what to drop — ' +
            'do not split their items across two orders, they would arrive separately.'
          );
        }

        if (result.orders.length === 1) {
          const only = result.orders[0]!;
          return `One order, ${formatPaise(only.totalPaise)}, covering ${only.members.join(', ')}. Build that cart and propose it.`;
        }

        const lines = result.orders.map(
          (order) =>
            `Order ${order.index + 1}: ${order.members.join(', ')} — ${formatPaise(order.totalPaise)}`,
        );
        return [
          `This needs ${result.orders.length} orders to stay under the ₹1000 cap:`,
          ...lines,
          '',
          'Build and propose them ONE AT A TIME. Each one is separately confirmed and ' +
            'separately placed — placing clears the cart, so the next order is built after ' +
            'the previous one has actually gone through. Tell the household this up front.',
        ].join('\n');
      },
    },

    {
      definition: {
        name: 'group_settle',
        description:
          'Work out who owes the payer what, after a group order has been paid for. Fees, ' +
          'taxes and discounts are shared in proportion to what each person ordered. Use ' +
          'the amount actually charged, not your own total.',
        inputSchema: {
          type: 'object',
          properties: {
            members: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  member: { type: 'string' },
                  rupees: { type: 'number', description: "This person's items, before fees." },
                },
                required: ['member', 'rupees'],
                additionalProperties: false,
              },
            },
            chargedRupees: { type: 'number', description: 'What Swiggy actually took.' },
            payer: { type: 'string', description: 'Who paid.' },
          },
          required: ['members', 'chargedRupees', 'payer'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = settleSchema.safeParse(raw);
        if (!parsed.success) return 'Rejected: need at least two members, a charged total, and a payer.';
        const { members, chargedRupees, payer } = parsed.data;
        if (!members.some((m) => m.member === payer)) {
          return `Rejected: "${payer}" is not one of the members listed.`;
        }
        const result = settle(
          members.map((m) => ({ member: m.member, subtotalPaise: Math.round(m.rupees * 100) })),
          Math.round(chargedRupees * 100),
          payer,
        );
        return `${describeSettlement(result)}\n\nSend this as it is. Never ask anyone for a UPI ID.`;
      },
    },
  ];
}
