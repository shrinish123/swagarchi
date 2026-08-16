import { assertReadOnly } from './safety.js';

/** Domains the harness touches. */
export type Domain = 'food' | 'instamart';

export interface ProbeContext {
  /** Resolved from the first probe; live and mock ids differ, so keep them apart. */
  addressId: string | undefined;
  restaurantId: string | undefined;
  /** A dish name seen in the live catalogue, reused for menu search. */
  dishQuery: string | undefined;
}

export interface Probe {
  name: string;
  domain: Domain;
  tool: string;
  /** Why this probe exists — printed in the dry-run audit. */
  rationale: string;
  /** Returns undefined to skip when a prerequisite wasn't resolved. */
  args: (ctx: ProbeContext) => Record<string, unknown> | undefined;
  /** Pull follow-on values (addressId, restaurantId) out of a live response. */
  harvest?: (data: unknown, ctx: ProbeContext) => void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The probe set. Ordered: address resolution first, because almost every other
 * Food and Instamart tool requires an addressId.
 *
 * Every `tool` here is checked against the read-only allowlist at call time.
 */
export const PROBES: Probe[] = [
  {
    name: 'food/get_addresses',
    domain: 'food',
    tool: 'get_addresses',
    rationale:
      'Confirms `data` really is a bare array (our mock says so) and that coordinates are ' +
      'genuinely stripped for privacy as documented.',
    args: () => ({}),
    harvest: (data, ctx) => {
      // Keyed under `addresses`, never a bare array.
      const list = asRecord(data)?.['addresses'];
      if (!Array.isArray(list) || list.length === 0) return;
      const id = asRecord(list[0])?.['id'];
      if (typeof id === 'string') ctx.addressId = id;
    },
  },
  {
    name: 'food/search_restaurants',
    domain: 'food',
    tool: 'search_restaurants',
    rationale:
      'The `availabilityStatus` / `distanceKm` fields our agent policy depends on, and whether ' +
      '`data` is keyed by `restaurants` as the recipe implies.',
    args: (ctx) => (ctx.addressId ? { addressId: ctx.addressId, query: 'biryani' } : undefined),
    harvest: (data, ctx) => {
      const record = asRecord(data);
      const list = record?.['restaurants'];
      if (!Array.isArray(list) || list.length === 0) return;
      const first = asRecord(list[0]);
      const id = first?.['id'] ?? first?.['restaurantId'];
      if (typeof id === 'string') ctx.restaurantId = id;
    },
  },
  {
    name: 'food/get_restaurant_menu',
    domain: 'food',
    tool: 'get_restaurant_menu',
    rationale: 'Category pagination shape, and the compact-view field set.',
    args: (ctx) =>
      ctx.addressId && ctx.restaurantId
        ? { addressId: ctx.addressId, restaurantId: ctx.restaurantId }
        : undefined,
    /**
     * Harvest a search term broad enough to match several items on BOTH sides.
     *
     * This used to take the first menu item's full name — "Chicken Biryani" —
     * which matched one item in the mock's small catalogue and eight in
     * production's. Shape comparison across a 1-item sample and an 8-item one
     * is not a comparison: a field carried by *some* items appears in the
     * larger union and is absent from the smaller, and the run reports a gap
     * that is purely an artifact of sample size. That is what kept
     * `variantsV2` showing as missing from a mock that demonstrably emits it.
     *
     * A category title ("Biryani") is broad by construction, so both
     * catalogues return a handful. Falls back to the first word of a dish name,
     * then to a literal, so a run never depends on one shape of menu.
     */
    harvest: (data, ctx) => {
      const record = asRecord(data);
      const categories = record?.['categories'];
      if (!Array.isArray(categories)) return;

      for (const category of categories) {
        const title = asRecord(category)?.['title'];
        const items = asRecord(category)?.['items'];
        if (typeof title === 'string' && title.length >= 4 && Array.isArray(items) && items.length > 1) {
          ctx.dishQuery = title;
          return;
        }
      }

      for (const category of categories) {
        const items = asRecord(category)?.['items'];
        if (Array.isArray(items) && items.length > 0) {
          const name = asRecord(items[0])?.['name'];
          if (typeof name === 'string') {
            // First word only — a whole dish name is too narrow to compare on.
            ctx.dishQuery = name.split(/\s+/)[0] ?? name;
            return;
          }
        }
      }
    },
  },
  // `search_menu` returns TWO different shapes depending on whether it is
  // scoped to a restaurant — ADR 0005 documents this, and it has to be probed
  // as two probes rather than one.
  //
  // It used to be one, with `restaurantIdOfAddedItem` added only when a
  // restaurant id happened to be in scope. When the two sides discovered
  // different ids, live answered scoped and the mock answered unscoped, and
  // the run compared the scoped shape against the unscoped one. That single
  // conflation manufactured most of the noise in the 2026-08-16 run: five
  // fields reported as invented by the mock, two as missing from it, and
  // `price`, `menu_item_id` and `inStock` reported as *optional in production*
  // when all three are present on every live item ever sampled.
  {
    name: 'food/search_menu',
    domain: 'food',
    tool: 'search_menu',
    rationale:
      'The unscoped shape: a flat cross-restaurant hit list, each item carrying its ' +
      'restaurant. Deliberately never passes restaurantIdOfAddedItem.',
    args: (ctx) =>
      ctx.addressId ? { addressId: ctx.addressId, query: ctx.dishQuery ?? 'biryani' } : undefined,
  },
  {
    name: 'food/search_menu__scoped',
    domain: 'food',
    tool: 'search_menu',
    rationale:
      'THE critical one: scoped to a restaurant, items carry the customization detail — ' +
      'whether they really hold EITHER `variations` OR `variantsV2` and never both, plus ' +
      'the real addon shape. Our cart pricing depends on this.',
    args: (ctx) =>
      ctx.addressId && ctx.restaurantId
        ? {
            addressId: ctx.addressId,
            query: ctx.dishQuery ?? 'biryani',
            restaurantIdOfAddedItem: ctx.restaurantId,
          }
        : undefined,
  },
  {
    name: 'food/get_food_cart',
    domain: 'food',
    tool: 'get_food_cart',
    rationale:
      'Whether `availablePaymentMethods` is present — which reveals if this account is ' +
      'UPI-whitelisted, and therefore which of the two documented cart shapes we get.',
    args: (ctx) => (ctx.addressId ? { addressId: ctx.addressId } : undefined),
  },
  {
    name: 'food/fetch_food_coupons',
    domain: 'food',
    tool: 'fetch_food_coupons',
    rationale:
      'Whether `requiresOnlinePayment` actually exists — the COD-path filter in the recipe ' +
      'depends on it. Also proves the reference page is wrong: this needs restaurantId + addressId.',
    args: (ctx) =>
      ctx.addressId && ctx.restaurantId
        ? { addressId: ctx.addressId, restaurantId: ctx.restaurantId }
        : undefined,
  },
  {
    name: 'food/get_payment_options',
    domain: 'food',
    tool: 'get_payment_options',
    rationale:
      'The picker model (platforms.mobile/desktop, cod, allMethods) and — with an empty cart — ' +
      'whether it really returns success:false for that valid business state.',
    args: (ctx) => (ctx.addressId ? { addressId: ctx.addressId } : {}),
  },
  {
    name: 'food/get_food_orders',
    domain: 'food',
    tool: 'get_food_orders',
    rationale:
      'The response our IdempotentOrderPlacer will read after a 5xx to decide whether an order ' +
      'landed. Getting this shape wrong defeats the whole guard. Needs addressId, undocumented.',
    args: (ctx) => (ctx.addressId ? { addressId: ctx.addressId } : undefined),
  },
  {
    name: 'instamart/get_addresses',
    domain: 'instamart',
    tool: 'get_addresses',
    rationale:
      'The same tool on the other server — Instamart adds `imWidgetV2Eligible`, so "shared tool" ' +
      'does not mean "identical response".',
    args: () => ({}),
  },
  {
    name: 'instamart/search_products',
    domain: 'instamart',
    tool: 'search_products',
    rationale:
      'Whether variants are keyed `variations` (reference) or `variants` (recipe), and the real ' +
      'spinId/skuId shape. Also whether `similarProducts` is omitted or empty when absent.',
    // 'paneer', not 'milk': `similarProducts` is emitted only when similar
    // items exist, and a query that does not trigger it makes the harness
    // report the field as fictional in the mock when it is real in both.
    // Probe queries have to exercise the conditional branches, or the run
    // produces false positives that read exactly like drift.
    args: (ctx) => (ctx.addressId ? { addressId: ctx.addressId, query: 'paneer' } : undefined),
  },
  {
    name: 'instamart/your_go_to_items',
    domain: 'instamart',
    tool: 'your_go_to_items',
    rationale: 'The reorder path Bawarchi leans on for pantry restock.',
    args: (ctx) => (ctx.addressId ? { addressId: ctx.addressId } : undefined),
  },
  {
    name: 'instamart/get_cart',
    domain: 'instamart',
    tool: 'get_cart',
    rationale:
      'Bill breakdown and whether `availablePaymentMethods` is always present here, unlike Food.',
    args: () => ({}),
  },
  {
    name: 'instamart/get_orders',
    domain: 'instamart',
    tool: 'get_orders',
    rationale: 'The Instamart half of the check-then-retry guard.',
    args: () => ({}),
  },
];

/**
 * Deliberately-invalid arguments on read-only tools, so we capture how Swiggy
 * really reports a domain failure. Still read-only: a bad addressId cannot
 * mutate anything. Recorded separately because the error path is where the
 * classifier lives, and guessing its text would defeat the point.
 */
export const ERROR_PROBES: Probe[] = [
  {
    name: 'food/search_restaurants__bad_address',
    domain: 'food',
    tool: 'search_restaurants',
    rationale: 'How a domain failure is signalled: isError, structuredContent, and message text.',
    args: () => ({ addressId: 'not-a-real-address', query: 'biryani' }),
  },
  {
    name: 'food/get_food_cart__bad_address',
    domain: 'food',
    tool: 'get_food_cart',
    rationale: 'Confirms the failure shape is uniform across Food tools.',
    args: () => ({ addressId: 'not-a-real-address' }),
  },
  {
    name: 'instamart/search_products__bad_address',
    domain: 'instamart',
    tool: 'search_products',
    rationale:
      'Whether a tool that returns the JSON envelope on success also uses prose on failure.',
    args: () => ({ addressId: 'not-a-real-address', query: 'milk' }),
  },
];

/** Fails loudly at startup if a probe ever names a mutating tool. */
export function assertProbesSafe(): void {
  for (const probe of [...PROBES, ...ERROR_PROBES]) assertReadOnly(probe.tool);
}
