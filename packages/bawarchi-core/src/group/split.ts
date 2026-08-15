import type { CartLineSnapshot } from '../proposal.js';
import { FOOD_CART_CAP_PAISE } from '../trajectory.js';

/**
 * Getting a group order past the ₹1000 cap.
 *
 * Swiggy will not place a Food order above ₹1000, and six people ordering
 * lunch clear that easily. The order therefore has to become several orders —
 * which is a bin-packing problem with an unusual objective, because the thing
 * being minimised is not bins.
 *
 * **A person's items must not be split across orders.** Two orders arrive at
 * different times; splitting someone's main from their drink means one of them
 * turns up cold and alone. So the unit of packing is a *member's whole
 * subtotal*, never an individual line, and a member who alone exceeds the cap
 * is an error the household has to resolve rather than something to be clever
 * about.
 *
 * Given that, fewest orders is the objective, and first-fit-decreasing is the
 * right tool: it is within 11/9 of optimal, it is deterministic, and — the part
 * that matters here — a person can look at the result and see why it grouped
 * the way it did. An optimal search that occasionally produced a different
 * grouping for the same input would make the confirmation card untrustworthy.
 */

export interface MemberBasket {
  /** Display name within the thread. Not an identity. */
  member: string;
  lines: CartLineSnapshot[];
  subtotalPaise: number;
}

export interface SplitOrder {
  index: number;
  members: string[];
  lines: CartLineSnapshot[];
  totalPaise: number;
}

export type SplitResult =
  | { ok: true; orders: SplitOrder[] }
  | {
      ok: false;
      /** A member whose own basket cannot fit in any order. */
      reason: 'member-over-cap';
      member: string;
      subtotalPaise: number;
    };

/**
 * Pack member baskets into as few orders as will fit under the cap.
 *
 * `capPaise` defaults to the Food cap. The comparison is strict `>` against a
 * cap that Swiggy enforces as "must stay under", matching how `propose_order`
 * already rejects a cart at or above ₹1000.
 */
export function splitAcrossCap(
  baskets: readonly MemberBasket[],
  capPaise: number = FOOD_CART_CAP_PAISE,
): SplitResult {
  const oversized = baskets.find((b) => b.subtotalPaise >= capPaise);
  if (oversized) {
    return {
      ok: false,
      reason: 'member-over-cap',
      member: oversized.member,
      subtotalPaise: oversized.subtotalPaise,
    };
  }

  // Decreasing by subtotal, ties broken by name so the result is stable for a
  // given input rather than depending on insertion order.
  const sorted = [...baskets].sort(
    (a, b) => b.subtotalPaise - a.subtotalPaise || a.member.localeCompare(b.member),
  );

  const orders: SplitOrder[] = [];
  for (const basket of sorted) {
    const home = orders.find((order) => order.totalPaise + basket.subtotalPaise < capPaise);
    if (home) {
      home.members.push(basket.member);
      home.lines.push(...basket.lines);
      home.totalPaise += basket.subtotalPaise;
      continue;
    }
    orders.push({
      index: orders.length,
      members: [basket.member],
      lines: [...basket.lines],
      totalPaise: basket.subtotalPaise,
    });
  }

  // Members read better alphabetically than in packing order on a card.
  for (const order of orders) order.members.sort((a, b) => a.localeCompare(b));

  return { ok: true, orders };
}
