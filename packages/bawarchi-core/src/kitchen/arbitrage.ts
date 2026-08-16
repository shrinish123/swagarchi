import { formatPaise } from '../proposal.js';

/**
 * Cook it or order it.
 *
 * The naive version of this feature compares a grocery bill against a delivery
 * bill and calls the cheaper one the answer. It is wrong twice, and both errors
 * push the same way — toward telling people to cook when they should not.
 *
 * **Groceries are not consumed by one meal.** A ₹400 basket that yields four
 * portions costs ₹100 against a ₹320 delivery, not ₹400. Comparing basket
 * against order compares a week to a night.
 *
 * **Ingredients already in the house are not a cost.** The dal in the cupboard
 * was paid for. Counting it again makes cooking look dearer than it is, which
 * is the opposite of the first error and does not cancel it out.
 *
 * What this deliberately does *not* do is price the cooking. Forty minutes is
 * worth something different to everyone, and a number we invented would be the
 * load-bearing input to the recommendation. Instead the comparison reports the
 * **saving and the time**, and lets the household do the division — "₹180 for
 * 40 minutes" is a sentence a person can answer and a model cannot.
 */

export interface CookOption {
  /** What the missing ingredients cost, all-in. */
  ingredientsPaise: number;
  /** Portions the basket yields. Must be at least 1. */
  servings: number;
  /** Hands-on plus waiting. Optional — omitted rather than guessed. */
  minutes?: number | undefined;
  /**
   * Ingredients the household already has, at what they would have cost.
   * Reported, never added: this is the double-count the comparison avoids.
   */
  pantryCreditPaise?: number | undefined;
}

export interface OrderOption {
  /** Delivered total: item, fees, taxes, after any coupon. */
  totalPaise: number;
  /** Portions the order feeds. Usually 1 for tiffin, more for a family pack. */
  servings: number;
  minutes?: number | undefined;
}

export type Verdict =
  /** Cooking is cheaper by enough to be worth mentioning. */
  | 'cook'
  /** Ordering is cheaper, or close enough that cooking is not worth it. */
  | 'order'
  /** Within the noise. Say so rather than inventing a winner. */
  | 'line-ball';

export interface Comparison {
  verdict: Verdict;
  cookPerServingPaise: number;
  orderPerServingPaise: number;
  /** Positive means cooking is cheaper, per serving. */
  savingPerServingPaise: number;
  /** Saving across every serving the cheaper option's basket yields. */
  totalSavingPaise: number;
  extraMinutes: number | undefined;
  /** One line, already in the product's voice. */
  summary: string;
  /** Set when the pantry made the difference — worth telling the household. */
  pantryNote: string | undefined;
}

/**
 * Below this per-serving gap the two are the same meal at the same price, and
 * a confident recommendation would be noise dressed as advice.
 */
export const LINE_BALL_PAISE = 3_000;

export function compareCookVsOrder(cook: CookOption, order: OrderOption): Comparison {
  const cookServings = Math.max(1, Math.floor(cook.servings));
  const orderServings = Math.max(1, Math.floor(order.servings));

  const cookPerServingPaise = Math.round(cook.ingredientsPaise / cookServings);
  const orderPerServingPaise = Math.round(order.totalPaise / orderServings);
  const savingPerServingPaise = orderPerServingPaise - cookPerServingPaise;

  // Across the basket, not across one meal — the whole point of the servings
  // correction is that the grocery spend keeps paying out.
  const totalSavingPaise = savingPerServingPaise * cookServings;

  const extraMinutes =
    cook.minutes !== undefined && order.minutes !== undefined
      ? Math.max(0, cook.minutes - order.minutes)
      : cook.minutes;

  const verdict: Verdict =
    Math.abs(savingPerServingPaise) < LINE_BALL_PAISE
      ? 'line-ball'
      : savingPerServingPaise > 0
        ? 'cook'
        : 'order';

  const credit = cook.pantryCreditPaise ?? 0;
  const pantryNote =
    credit > 0
      ? `${formatPaise(credit)} of this is already in the pantry, so it is not in the ${formatPaise(cook.ingredientsPaise)}.`
      : undefined;

  return {
    verdict,
    cookPerServingPaise,
    orderPerServingPaise,
    savingPerServingPaise,
    totalSavingPaise,
    extraMinutes,
    summary: summarise(verdict, {
      cookPerServingPaise,
      orderPerServingPaise,
      savingPerServingPaise,
      totalSavingPaise,
      cookServings,
      extraMinutes,
    }),
    pantryNote,
  };
}

function summarise(
  verdict: Verdict,
  facts: {
    cookPerServingPaise: number;
    orderPerServingPaise: number;
    savingPerServingPaise: number;
    totalSavingPaise: number;
    cookServings: number;
    extraMinutes: number | undefined;
  },
): string {
  const cook = formatPaise(facts.cookPerServingPaise);
  const order = formatPaise(facts.orderPerServingPaise);
  // Zero is not "no work", it is "no *extra* work" — cooking came out at or
  // under the delivery wait. Saying "for about 0 minutes' work" claims the meal
  // cooks itself, so the clause is dropped instead.
  const time =
    facts.extraMinutes !== undefined && facts.extraMinutes > 0
      ? ` for about ${facts.extraMinutes} minutes' work`
      : '';

  if (verdict === 'line-ball') {
    return `Much of a muchness — ${cook} a portion to cook against ${order} delivered. Not worth cooking for the money${facts.extraMinutes !== undefined && facts.extraMinutes > 0 ? `, and it is ${facts.extraMinutes} minutes` : ''}.`;
  }

  if (verdict === 'cook') {
    const across =
      facts.cookServings > 1
        ? ` The shopping does ${facts.cookServings} portions, so that is ${formatPaise(facts.totalSavingPaise)} across the lot.`
        : '';
    return `Cooking saves ${formatPaise(facts.savingPerServingPaise)} a portion — ${cook} against ${order} delivered${time}.${across}`;
  }

  return `Ordering wins: ${order} a portion delivered against ${cook} to cook${time ? `, and it saves you the${time.replace(' for about', '')}` : ''}.`;
}

/**
 * The comparison as a table a person can actually read on a phone.
 *
 * WhatsApp renders text between triple backticks in a monospace font, which is
 * the only way to get columns to line up in a chat. Prose was hiding the one
 * thing being asked for: "dono almost barabar hain" is a sentence you have to
 * parse, while two numbers under each other is a glance.
 *
 * Kept to three rows and narrow enough for a phone in portrait. Anything wider
 * wraps, and a wrapped monospace table is worse than the prose it replaced.
 */
export function comparisonTable(
  comparison: Comparison,
  labels: { cook: string; order: string } = { cook: 'Cook', order: 'Order' },
): string {
  const rupees = (paise: number): string => `₹${Math.round(paise / 100)}`;
  const cook = labels.cook.slice(0, 10);
  const order = labels.order.slice(0, 10);
  const width = Math.max(cook.length, order.length, 6);
  const pad = (s: string): string => s.padEnd(width);

  const rows = [
    `${pad('')}  per plate`,
    `${pad(cook)}  ${rupees(comparison.cookPerServingPaise)}`,
    `${pad(order)}  ${rupees(comparison.orderPerServingPaise)}`,
  ];

  // The gap is the answer to the question they asked, so it gets its own line
  // rather than being left for the reader to subtract.
  if (comparison.verdict !== 'line-ball') {
    const cheaper = comparison.verdict === 'cook' ? cook : order;
    const gap = Math.abs(comparison.savingPerServingPaise);
    rows.push(`${pad('')}  ${cheaper} saves ${rupees(gap)}`);
  }

  return `\`\`\`\n${rows.join('\n')}\n\`\`\``;
}
