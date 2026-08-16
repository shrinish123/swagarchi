import type { CartSnapshot, CartLineSnapshot } from './proposal.js';

/**
 * Turning a Swiggy cart response into something the gate can hash.
 *
 * Money is converted to **paise** here and nowhere else. Swiggy returns rupees,
 * sometimes as a number and sometimes as a string (`cartTotalAmount` is a
 * string on Instamart). Comparing floats across a confirm boundary would make
 * the gate fire on rounding, so everything becomes an integer at the edge.
 */

function toPaise(value: unknown): number {
  if (typeof value === 'number') return Math.round(value * 100);
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^\d.-]/g, ''));
    return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
  }
  return 0;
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

function stringsFrom(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/**
 * Food cart → snapshot.
 *
 * Returns undefined when the cart is empty or unreadable. That distinction
 * matters: the gate treats "cannot read" as a refusal, never as "unchanged".
 */
export function foodCartToSnapshot(payload: unknown): CartSnapshot | undefined {
  const cart = asRecord(payload);
  if (!cart) return undefined;

  // An empty Food cart leaks Swiggy's raw upstream response — statusCode, tid,
  // sid, data: null — with no items key at all. Nothing to confirm.
  const rawItems = cart['items'];
  if (!Array.isArray(rawItems) || rawItems.length === 0) return undefined;

  const lines: CartLineSnapshot[] = [];
  for (const entry of rawItems) {
    const item = asRecord(entry);
    if (!item) continue;
    const id = item['itemId'] ?? item['menu_item_id'];
    if (typeof id !== 'string') continue;

    lines.push({
      id,
      name: typeof item['name'] === 'string' ? item['name'] : id,
      quantity: typeof item['quantity'] === 'number' ? item['quantity'] : 1,
      linePaise: toPaise(item['total'] ?? item['linePaise']),
      // Variants and addons are part of what was agreed to: same price,
      // different food, is still a different order.
      options: [...stringsFrom(item['variations']), ...stringsFrom(item['addons'])].sort(),
    });
  }
  if (lines.length === 0) return undefined;

  const bill = asRecord(cart['billBreakdown']);
  const total = bill?.['total'] ?? cart['total'];

  return {
    restaurantId: typeof cart['restaurantId'] === 'string' ? cart['restaurantId'] : undefined,
    lines,
    totalPaise: toPaise(total),
  };
}

/** Instamart cart → snapshot. `cartAbsent` is the empty signal here. */
export function instamartCartToSnapshot(
  payload: unknown,
  addressId?: string,
): CartSnapshot | undefined {
  const cart = asRecord(payload);
  if (!cart) return undefined;
  if (cart['cartAbsent'] === true) return undefined;

  const rawItems = cart['items'];
  if (!Array.isArray(rawItems) || rawItems.length === 0) return undefined;

  const lines: CartLineSnapshot[] = [];
  for (const entry of rawItems) {
    const item = asRecord(entry);
    if (!item) continue;
    const id = item['spinId'];
    if (typeof id !== 'string') continue;

    // Measured against a live populated cart. The recorded fixture was an empty
    // one, so these names were previously guessed — `name` and `lineTotal`,
    // neither of which Instamart sends. Every line therefore rendered as its
    // spinId at ₹0 while the total came out right, which is the worst possible
    // shape for a card someone taps to spend money.
    const quantity = typeof item['quantity'] === 'number' ? item['quantity'] : 1;
    const unitPrice = item['discountedFinalPrice'] ?? item['mrp'];
    const named = firstString(item['itemName'], item['name'], item['displayName']);
    const variant = firstString(item['itemVariant']);

    lines.push({
      id,
      // The variant is the difference between "Onion" and "Onion, 1 kg", and on
      // a grocery card that is most of what tells you the price is sane.
      name: named ? (variant ? `${named} (${variant})` : named) : id,
      quantity,
      // `discountedFinalPrice` sits beside `mrp`, so it is a per-unit price and
      // is multiplied out. `lineTotal`/`total` stay as fallbacks in case a cart
      // ever sends a pre-multiplied figure instead.
      linePaise:
        unitPrice !== undefined
          ? toPaise(unitPrice) * quantity
          : toPaise(item['lineTotal'] ?? item['total']),
    });
  }
  if (lines.length === 0) return undefined;

  const bill = asRecord(cart['billBreakdown']);
  const toPay = asRecord(bill?.['toPay']);
  const total = toPay?.['value'] ?? cart['cartTotalAmount'] ?? cart['total'];

  return {
    addressId: addressId ?? (typeof cart['addressId'] === 'string' ? cart['addressId'] : undefined),
    lines,
    totalPaise: toPaise(total),
  };
}

/** One-line summary for the confirm card. */
export function describeCart(cart: CartSnapshot): string {
  const items = cart.lines
    .map((line) => (line.quantity > 1 ? `${line.quantity}× ${line.name}` : line.name))
    .join(', ');
  return `${items} — ₹${(cart.totalPaise / 100).toFixed(0)}`;
}
