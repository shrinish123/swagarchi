/**
 * How each tool's response reaches the client.
 *
 * Measured against live `mcp.swiggy.com` on 2026-08-09 (see ADR 0005). This is
 * NOT what the docs describe — the documented `{success, data, message}`
 * envelope is Swiggy's internal HTTP shape, and only three Instamart tools
 * actually put it on the wire.
 *
 * Two modes exist in production:
 *
 *   'structured'  content[0].text = prose written for the LLM
 *                 structuredContent = the payload, NOT envelope-wrapped
 *
 *   'envelope'    content[0].text = JSON.stringify({success, data, message})
 *                 structuredContent = absent
 *
 * A client cannot assume either one. That is the point.
 */

export type DeliveryMode = 'structured' | 'envelope';

/** Verified by direct observation. */
const FOOD_DELIVERY: Record<string, DeliveryMode> = {
  get_addresses: 'structured',
  search_restaurants: 'structured',
  get_restaurant_menu: 'structured',
  search_menu: 'structured',
  fetch_food_coupons: 'structured',
  get_food_cart: 'structured',
  get_food_orders: 'structured',
  get_payment_options: 'structured',
};

const INSTAMART_DELIVERY: Record<string, DeliveryMode> = {
  get_addresses: 'structured',
  get_orders: 'structured',
  // The three that ship the documented envelope as JSON text, with no
  // structuredContent at all. Same server as the two above.
  search_products: 'envelope',
  your_go_to_items: 'envelope',
  get_cart: 'envelope',
};

/**
 * Tools we cannot reach read-only against production (they mutate, place
 * orders, or move money), so their mode is inferred rather than measured.
 * Grouped by the mode their sibling tools use on the same server.
 */
const FOOD_UNVERIFIED: Record<string, DeliveryMode> = {
  update_food_cart: 'structured',
  flush_food_cart: 'structured',
  apply_food_coupon: 'structured',
  place_food_order: 'structured',
  confirm_order: 'structured',
  check_payment_status: 'structured',
  track_food_order: 'structured',
  get_food_order_details: 'structured',
  get_food_delivery_status: 'structured',
  report_error: 'structured',
};

const INSTAMART_UNVERIFIED: Record<string, DeliveryMode> = {
  update_cart: 'envelope',
  clear_cart: 'envelope',
  checkout: 'structured',
  confirm_order: 'structured',
  check_payment_status: 'structured',
  track_order: 'structured',
  get_delivery_status: 'structured',
  get_payment_options: 'structured',
  report_error: 'structured',
};

/** True when the mode was observed live rather than inferred. */
export function isVerifiedDelivery(domain: 'food' | 'instamart', tool: string): boolean {
  const table = domain === 'food' ? FOOD_DELIVERY : INSTAMART_DELIVERY;
  return tool in table;
}

export function deliveryFor(domain: 'food' | 'instamart', tool: string): DeliveryMode {
  const verified = domain === 'food' ? FOOD_DELIVERY : INSTAMART_DELIVERY;
  const inferred = domain === 'food' ? FOOD_UNVERIFIED : INSTAMART_UNVERIFIED;
  return verified[tool] ?? inferred[tool] ?? 'structured';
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
