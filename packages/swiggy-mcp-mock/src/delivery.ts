/**
 * How each tool's response reaches the client.
 *
 * Measured against live `mcp.swiggy.com` on 2026-08-09 (ADR 0005) and
 * **re-measured 2026-08-16**, when the conformance harness caught it having
 * changed. This is NOT what the docs describe.
 *
 * The 2026-08-16 measurement, per server:
 *
 *   Food     success: prose in the text block, unwrapped payload in
 *                     `structuredContent`
 *            failure: `isError`, `structuredContent` present but EMPTY, prose
 *                     carrying a Report ID
 *
 *   Instamart success: the documented `{success,data,message}` envelope,
 *                     pretty-printed in the text block, AND the unwrapped
 *                     payload in `structuredContent` — both at once
 *            failure: `isError`, the envelope pretty-printed in the text
 *                     block, AND the whole envelope repeated in
 *                     `structuredContent`
 *
 * What actually changed: Instamart did not move from envelope to structured.
 * It **started sending both**. Before, those three tools shipped the envelope
 * with no `structuredContent` at all; now every Instamart tool ships the
 * envelope *and* a structured payload. A client reading `structuredContent`
 * first sees a clean payload and never notices; a client that keyed on "these
 * three tools are envelope tools" now reads them wrongly.
 *
 * The sharpest consequence is on failures. An Instamart failure has
 * `structuredContent` **present and non-empty** — it holds the failure
 * envelope, `success: false` and all. So "structuredContent exists ⇒ success"
 * is not merely wrong, it is confidently wrong in the one direction that
 * matters.
 */

export type DeliveryMode =
  /** Prose in the text block; unwrapped payload in `structuredContent`. */
  | 'structured'
  /** Envelope JSON in the text block; no `structuredContent`. */
  | 'envelope'
  /** Envelope JSON in the text block AND unwrapped payload in `structuredContent`. */
  | 'both';

export type FailureMode =
  /** `isError`, EMPTY `structuredContent`, Report ID prose. */
  | 'toolError'
  /** `isError`, envelope JSON in text, the same envelope in `structuredContent`. */
  | 'envelopeBoth';

export interface ToolDelivery {
  success: DeliveryMode;
  failure: FailureMode;
}

/** Food: prose success, Report ID failure. */
const FOOD_STYLE: ToolDelivery = { success: 'structured', failure: 'toolError' };
/** Instamart: envelope and structured payload together, both ways. */
const INSTAMART_STYLE: ToolDelivery = { success: 'both', failure: 'envelopeBoth' };

/** Verified by direct observation 2026-08-16. */
const FOOD_DELIVERY: Record<string, ToolDelivery> = {
  get_addresses: FOOD_STYLE,
  search_restaurants: FOOD_STYLE,
  get_restaurant_menu: FOOD_STYLE,
  search_menu: FOOD_STYLE,
  fetch_food_coupons: FOOD_STYLE,
  get_food_cart: FOOD_STYLE,
  get_food_orders: FOOD_STYLE,
  get_payment_options: FOOD_STYLE,
};

const INSTAMART_DELIVERY: Record<string, ToolDelivery> = {
  get_addresses: INSTAMART_STYLE,
  get_orders: INSTAMART_STYLE,
  get_cart: INSTAMART_STYLE,
  search_products: INSTAMART_STYLE,
  your_go_to_items: INSTAMART_STYLE,
};

/**
 * Tools we cannot reach read-only against production (they mutate, place
 * orders, or move money), so their mode is inferred from their server's style
 * rather than measured.
 */
const FOOD_UNVERIFIED: Record<string, ToolDelivery> = {
  update_food_cart: FOOD_STYLE,
  flush_food_cart: FOOD_STYLE,
  apply_food_coupon: FOOD_STYLE,
  place_food_order: FOOD_STYLE,
  confirm_order: FOOD_STYLE,
  check_payment_status: FOOD_STYLE,
  track_food_order: FOOD_STYLE,
  get_food_order_details: FOOD_STYLE,
  get_food_delivery_status: FOOD_STYLE,
  report_error: FOOD_STYLE,
};

const INSTAMART_UNVERIFIED: Record<string, ToolDelivery> = {
  update_cart: INSTAMART_STYLE,
  clear_cart: INSTAMART_STYLE,
  checkout: INSTAMART_STYLE,
  confirm_order: INSTAMART_STYLE,
  check_payment_status: INSTAMART_STYLE,
  track_order: INSTAMART_STYLE,
  get_delivery_status: INSTAMART_STYLE,
  get_payment_options: INSTAMART_STYLE,
  report_error: INSTAMART_STYLE,
};

/** True when the mode was observed live rather than inferred. */
export function isVerifiedDelivery(domain: 'food' | 'instamart', tool: string): boolean {
  const table = domain === 'food' ? FOOD_DELIVERY : INSTAMART_DELIVERY;
  return tool in table;
}

export function deliveryFor(domain: 'food' | 'instamart', tool: string): ToolDelivery {
  const verified = domain === 'food' ? FOOD_DELIVERY : INSTAMART_DELIVERY;
  const inferred = domain === 'food' ? FOOD_UNVERIFIED : INSTAMART_UNVERIFIED;
  const fallback = domain === 'food' ? FOOD_STYLE : INSTAMART_STYLE;
  return verified[tool] ?? inferred[tool] ?? fallback;
}

/**
 * Tools live Instamart does NOT expose, despite having reference pages.
 * Kept out of the mock so a client cannot build on something that isn't there.
 */
export const INSTAMART_ABSENT_LIVE = [
  'apply_coupon',
  'list_coupons',
  'create_address',
  'delete_address',
  'get_order_details',
] as const;
