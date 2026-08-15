import { formatPaise } from '../proposal.js';

/**
 * Who owes what.
 *
 * Swiggy takes one payment for one order, so "per-person UPI" cannot mean
 * splitting the charge at the payment gateway — one person pays and the rest
 * settle up. What this module produces is that settlement, and the only thing
 * it has to get exactly right is that **the shares sum to the amount actually
 * charged**. Not approximately. A split that loses three paise to rounding is a
 * split someone will re-add by hand, find wrong, and stop trusting.
 *
 * Fees, taxes and delivery are shared **proportionally to what each person
 * ordered**, not equally. Equal splitting of a delivery fee is defensible;
 * equal splitting of taxes on a bill where one person ordered ₹500 and another
 * ₹120 is not, and mixing the two rules in one bill produces a number nobody
 * can reproduce. One rule, applied to everything above the item subtotals.
 *
 * A discount is the same arithmetic with the sign flipped, which is why
 * `adjustmentPaise` is a single signed field rather than a fee and a coupon.
 */

export interface MemberSubtotal {
  member: string;
  subtotalPaise: number;
}

export interface Share {
  member: string;
  /** What this person ordered, before anything shared. */
  subtotalPaise: number;
  /** Their portion of fees, taxes and discounts. Negative when in credit. */
  adjustmentPaise: number;
  /** What they owe the payer. Always `subtotal + adjustment`. */
  owedPaise: number;
}

export interface Settlement {
  shares: Share[];
  /** Who fronted the money. */
  payer: string;
  /** The amount actually charged. `shares` sums to exactly this. */
  chargedPaise: number;
  /** Sum of item subtotals, before shared costs. */
  subtotalPaise: number;
  /** Fees, taxes and discounts combined. Negative when the bill came in under. */
  adjustmentPaise: number;
}

/**
 * Split a charged total across members.
 *
 * @param charged what Swiggy actually took — the number on the payment page,
 *   not a recomputed estimate. Deriving it would let a fee we did not model
 *   silently vanish from the split.
 */
export function settle(
  members: readonly MemberSubtotal[],
  charged: number,
  payer: string,
): Settlement {
  const subtotalPaise = members.reduce((sum, m) => sum + m.subtotalPaise, 0);
  const adjustmentPaise = charged - subtotalPaise;

  const owed = allocateProportionally(
    members.map((m) => m.subtotalPaise),
    charged,
  );

  const shares = members.map((member, index): Share => {
    const owedPaise = owed[index] ?? 0;
    return {
      member: member.member,
      subtotalPaise: member.subtotalPaise,
      adjustmentPaise: owedPaise - member.subtotalPaise,
      owedPaise,
    };
  });

  return { shares, payer, chargedPaise: charged, subtotalPaise, adjustmentPaise };
}

/**
 * Split `total` across `weights` so the parts are integers summing to exactly
 * `total`.
 *
 * Largest remainder: floor everything, then hand the leftover paise out one at
 * a time to whoever was rounded down hardest. Ties go to the earlier index, so
 * the same input always produces the same split — a settlement that shuffled
 * between two runs would be indefensible when somebody queries it.
 *
 * Zero total weight (everyone ordered nothing, but a delivery fee exists) falls
 * back to an equal split, because proportional has no meaning there.
 */
export function allocateProportionally(
  weights: readonly number[],
  total: number,
): number[] {
  const count = weights.length;
  if (count === 0) return [];

  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  if (weightSum <= 0) {
    const base = Math.floor(total / count);
    const parts = new Array<number>(count).fill(base);
    let leftover = total - base * count;
    for (let i = 0; leftover > 0; i += 1, leftover -= 1) parts[i % count]! += 1;
    return parts;
  }

  const exact = weights.map((w) => (w * total) / weightSum);
  const parts = exact.map((value) => Math.floor(value));
  let leftover = total - parts.reduce((sum, p) => sum + p, 0);

  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);

  for (let i = 0; leftover > 0 && i < order.length; i += 1, leftover -= 1) {
    parts[order[i]!.index]! += 1;
  }
  // Negative leftover is possible only if `total` is negative; take back the
  // same way so the invariant holds either way.
  for (let i = 0; leftover < 0 && i < order.length; i += 1, leftover += 1) {
    parts[order[order.length - 1 - i]!.index]! -= 1;
  }

  return parts;
}

/** The settlement as lines for a chat message. */
export function describeSettlement(settlement: Settlement): string {
  const lines = settlement.shares
    .filter((share) => share.member !== settlement.payer)
    .map((share) => `• ${share.member}: ${formatPaise(share.owedPaise)}`);

  const payerShare = settlement.shares.find((s) => s.member === settlement.payer);
  const head = `${settlement.payer} paid ${formatPaise(settlement.chargedPaise)}.`;
  const own = payerShare ? ` Their own share was ${formatPaise(payerShare.owedPaise)}.` : '';

  if (lines.length === 0) return `${head}${own}`;

  const shared =
    settlement.adjustmentPaise === 0
      ? ''
      : `\n\n${settlement.adjustmentPaise > 0 ? 'Fees and taxes' : 'The discount'} of ` +
        `${formatPaise(Math.abs(settlement.adjustmentPaise))} is split by what each person ordered.`;

  return `${head}${own}\n\nOwed to ${settlement.payer}:\n${lines.join('\n')}${shared}`;
}
