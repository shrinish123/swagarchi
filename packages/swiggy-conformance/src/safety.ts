/**
 * The safety boundary. This harness runs against **live production Swiggy**,
 * where a mutating call spends real money and delivers real food.
 *
 * So the rule is not "be careful" — it is enforced twice, and every call in the
 * package goes through `assertReadOnly`:
 *
 *   1. An explicit allowlist. A tool absent from it cannot be called.
 *   2. An explicit denylist of everything known to mutate. Belt and braces: a
 *      typo that wrongly *adds* a tool to the allowlist still cannot get a
 *      write through.
 *
 * If you are extending this harness: adding a tool to `READ_ONLY_TOOLS` is a
 * decision that needs justifying in review, not a convenience.
 */

/**
 * Tools documented as `Behaviour: read-only` that we are willing to call.
 * Verified against the per-tool reference pages in docs/vendor/pages/.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  // Food — discover
  'get_addresses',
  'search_restaurants',
  'search_menu',
  'get_restaurant_menu',
  // Food — cart read (does not mutate; reflects the user's real cart)
  'get_food_cart',
  'fetch_food_coupons',
  // Food — payment options read (returns the picker; moves no money)
  'get_payment_options',
  // Food — order history / tracking reads
  'get_food_orders',
  // Instamart — discover
  'search_products',
  'your_go_to_items',
  // Instamart — cart read
  'get_cart',
  // Instamart — order history
  'get_orders',
]);

/**
 * Everything that mutates state, places an order, moves money, or changes the
 * user's account. Checked independently of the allowlist.
 */
export const FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  // Order placement — spends money, delivers food
  'place_food_order',
  'checkout',
  'book_table',
  // Payment finalisation
  'confirm_order',
  'check_payment_status',
  // Cart mutation
  'update_food_cart',
  'flush_food_cart',
  'update_cart',
  'clear_cart',
  'create_cart',
  // Coupons — mutate the cart's bill
  'apply_food_coupon',
  'apply_coupon',
  // Account mutation
  'create_address',
  'delete_address',
  // Sends mail on the user's behalf
  'report_error',
]);

export class UnsafeToolCallError extends Error {
  constructor(tool: string, reason: string) {
    super(
      `BLOCKED: refusing to call "${tool}" against live Swiggy — ${reason}. ` +
        'This harness is read-only by construction; see src/safety.ts.',
    );
    this.name = 'UnsafeToolCallError';
  }
}

/** Throws unless `tool` is provably safe to call against production. */
export function assertReadOnly(tool: string): void {
  if (FORBIDDEN_TOOLS.has(tool)) {
    throw new UnsafeToolCallError(tool, 'it is on the forbidden (mutating) list');
  }
  if (!READ_ONLY_TOOLS.has(tool)) {
    throw new UnsafeToolCallError(tool, 'it is not on the read-only allowlist');
  }
}

/** Sanity check run at startup: the two lists must not overlap. */
export function assertListsDisjoint(): void {
  const overlap = [...READ_ONLY_TOOLS].filter((t) => FORBIDDEN_TOOLS.has(t));
  if (overlap.length > 0) {
    throw new Error(
      `safety.ts is inconsistent: ${overlap.join(', ')} appears on both the ` +
        'read-only allowlist and the forbidden list. Refusing to run.',
    );
  }
}
