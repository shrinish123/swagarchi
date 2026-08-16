/**
 * Response payload builders, shaped to match **live production** rather than the
 * reference docs. Every shape here was measured on 2026-08-09; see ADR 0005 for
 * the full diff against what the docs claim.
 *
 * Where a field's type looks wrong — `totalRatings` as a string, `inStock` as a
 * number — that is deliberate. Production does that, and a client has to cope.
 */
import type { SwiggySuccessEnvelope } from '../envelope.js';
import { ok } from '../envelope.js';
import type { Address, MenuItem, Order, Product, Restaurant } from '../types.js';
import type { World } from '../world/world.js';

// ─── addresses (shared by both servers) ─────────────────────────────────────

/** Masked exactly as production does — last four digits only. */
function maskPhone(seed: string): string {
  let n = 0;
  for (const ch of seed) n = (n * 31 + ch.charCodeAt(0)) % 10_000;
  return `****${String(n).padStart(4, '0')}`;
}

/** Production maps the user's tag onto a coarse category. */
function addressCategory(tag: string): string {
  const normalized = tag.toLowerCase();
  if (normalized === 'home') return 'Home';
  if (normalized === 'work' || normalized === 'office') return 'Work';
  return 'Other';
}

export function buildAddressPayload(
  world: World,
  page: number | undefined,
  pageSize: number | undefined,
  extra: Record<string, unknown> = {},
): SwiggySuccessEnvelope<Record<string, unknown>> {
  const sorted = [...world.addresses].sort((a, b) => b.lastOrderedAt - a.lastOrderedAt);
  const currentPage = page ?? 1;
  const size = pageSize ?? 10;
  const start = (currentPage - 1) * size;
  const slice = sorted.slice(start, start + size);
  const totalPages = Math.max(1, Math.ceil(sorted.length / size));

  return ok(
    {
      // Keyed, never a bare array — structuredContent must be an object, which
      // is why production keys every list response.
      addresses: slice.map((a: Address) => ({
        id: a.id,
        // One flat line: "<Name>: <full address>". No separate area/city/pincode.
        addressLine: `${world.userName}: ${a.displayText}`,
        phoneNumber: maskPhone(a.id),
        addressCategory: addressCategory(a.label),
        addressTag: a.label,
      })),
      total: sorted.length,
      pagination: {
        page: currentPage,
        pageSize: size,
        total: sorted.length,
        totalPages,
        hasMore: start + slice.length < sorted.length,
      },
      ...extra,
    },
    `Found ${sorted.length} saved addresses (page ${currentPage} of ${totalPages}, showing ${slice.length}):\n` +
      slice
        .map((a, i) => `${i + 1}. [${a.label}] ${world.userName}: ${a.displayText} (ID: ${a.id})`)
        .join('\n') +
      '\n\nAsk the user which address to use for delivery.',
  );
}

// ─── Food ───────────────────────────────────────────────────────────────────

export function serializeRestaurant(r: Restaurant): Record<string, unknown> {
  return {
    id: r.id,
    name: r.name,
    cuisines: r.cuisines,
    // `avgRating`, not `rating`.
    avgRating: r.rating,
    // Strings in production, not numbers.
    totalRatings: formatRatingCount(r.ratingCount),
    costForTwo: `₹${r.costForTwo} for two`,
    areaName: r.area,
    distanceKm: r.distanceKm,
    deliveryTimeMinutes: r.deliveryTimeMins,
    deliveryTimeRange: `${r.deliveryTimeMins}-${r.deliveryTimeMins + 5} mins`,
    offer: r.offer,
    imageUrl: `https://media-assets.swiggy.com/swiggy/image/upload/RX_THUMBNAIL/IMAGES/VENDOR/${r.id}.jpg`,
    availabilityStatus: r.availabilityStatus,
    // Live returns this and the mock did not, so nothing downstream could ever
    // filter on it — which for a household food agent in India is close to the
    // most useful bit on the record. Live treats it as optional (it was absent
    // across 20 restaurants in one sample and present in another); the mock
    // knows it for every seeded restaurant and always emits it.
    veg: r.isVeg,
  };
}

function formatRatingCount(count: number): string {
  return count >= 1000 ? `${(count / 1000).toFixed(1)}K+ ratings` : `${count} ratings`;
}

/**
 * `search_menu` list entries.
 *
 * Measured surprise: the shape **depends on the arguments**. Scoped to one
 * restaurant (`restaurantIdOfAddedItem`), production drops the per-item
 * `restaurant_id` / `restaurant_name` — they would be redundant — and adds the
 * customization detail (`addons`, `variantsV2`, `hasVariants`, `isVeg`).
 * Unscoped, it does the opposite. A client that types this response one way
 * breaks on the other.
 *
 * Note the snake_case keys sitting beside camelCase ones either way.
 */
export function serializeSearchMenuItem(
  item: MenuItem,
  restaurant: Restaurant,
  scoped: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: item.name,
    price: item.price,
    menu_item_id: item.id,
    // A number, not a boolean.
    inStock: item.inStock ? 1 : 0,
    imageUrl: `https://media-assets.swiggy.com/swiggy/image/upload/ITEMS/${item.id}.jpg`,
    hasAddons: item.hasAddons,
  };
  // A string, not a number — and absent entirely on unrated items.
  if (item.rating !== undefined) base['rating'] = item.rating.toFixed(1);

  // Live returns this on the unscoped call too, and it is the single most
  // useful bit on an Indian menu item — withholding it meant nothing built
  // against the mock could offer a veg filter on a cross-restaurant search.
  base['isVeg'] = item.isVeg;

  if (scoped) {
    base['hasVariants'] = item.hasVariants;
    base['totalRatings'] = formatRatingCount(restaurant.ratingCount);
    if (item.addons.length > 0) {
      base['addons'] = item.addons.map((group) => ({
        groupId: group.groupId,
        groupName: group.groupName,
        // Production omits per-choice stock here — only id/name/price.
        choices: group.choices.map((choice) => ({
          id: choice.id,
          name: choice.name,
          price: choice.price,
        })),
        minAddons: 0,
        maxAddons: group.choices.length,
        maxFreeAddons: 0,
      }));
    }
    // BOTH formats, whichever this item uses. The legacy `variations` shape was
    // seeded from the start and then never serialized — so the mock claimed to
    // model two variant formats while only ever emitting one, and a client
    // built against it would never learn the other exists. That is exactly the
    // thing this tool's probe was written to check.
    //
    // Never both on the same item: ADR 0005 records that production picks one
    // per item, and cart pricing reads whichever is present.
    if (item.variantsV2) {
      base['variantsV2'] = item.variantsV2;
    } else if (item.variations) {
      // FLAT, measured 2026-08-16 — production's legacy `variations` is the
      // list of variations itself, not a list of groups containing them. The
      // internal model groups them (that is how the cart resolves a selection),
      // so the grouping is flattened away here rather than leaked onto the
      // wire, where it would have a client reading `variations[0].price` and
      // finding undefined against live.
      base['variations'] = item.variations.flatMap((group) =>
        group.variations.map((variation) => ({
          id: variation.id,
          name: variation.name,
          price: variation.price,
          // NUMBERS, not booleans — the same trap `inStock` sets at item level
          // (ADR 0005), repeated one level down where it is easier to miss.
          // A client writing `if (v.default)` survives; one writing
          // `v.default === true` silently never matches.
          default: variation.default ? 1 : 0,
          inStock: variation.inStock ? 1 : 0,
          // Live carries this per variation; the internal model only has it on
          // the item, and a variation of a veg dish is veg.
          isVeg: item.isVeg,
        })),
      );
    }
  } else {
    base['restaurant_id'] = restaurant.id;
    base['restaurant_name'] = restaurant.name;
  }
  return base;
}

/** Compact menu item, as `get_restaurant_menu` returns inside a category. */
export function serializeMenuListItem(item: MenuItem): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: item.id,
    name: item.name,
    description: item.description,
    price: item.price,
    inStock: item.inStock ? 1 : 0,
    isVeg: item.isVeg,
    imageUrl: `https://media-assets.swiggy.com/swiggy/image/upload/ITEMS/${item.id}.jpg`,
    hasVariants: item.hasVariants,
    hasAddons: item.hasAddons,
  };
  // Both optional in production — omitted entirely, never nulled. A client that
  // assumes they are always present is the bug this reproduces.
  if (item.rating !== undefined) {
    base['rating'] = item.rating.toFixed(1);
    base['isBestseller'] = item.rating >= 4.5;
  }
  return base;
}

/**
 * The raw upstream response `get_food_cart` leaks for an empty cart. `tid`,
 * `sid`, `deviceId` and `statusCode` are Swiggy's internal HTTP fields, not an
 * MCP contract — reproduced because a client will meet them, but treat as
 * unstable.
 */
export function emptyFoodCartLeak(addressId: string, world: World): Record<string, unknown> {
  return {
    statusCode: 0,
    statusMessage: 'done successfully',
    statusTitle: null,
    ctaText: null,
    ctaAction: null,
    data: null,
    errorCodes: null,
    tid: `tid_${String(world.rng.int(100000, 999999))}`,
    sid: `sid_${String(world.rng.int(100000, 999999))}`,
    deviceId: `dev_${String(world.rng.int(100000, 999999))}`,
    successful: true,
    addressId,
  };
}

export function serializeMenuRestaurant(r: Restaurant): Record<string, unknown> {
  return {
    id: r.id,
    name: r.name,
    city: 'Bengaluru',
    areaName: r.area,
    cuisines: r.cuisines,
    avgRating: r.rating,
    avgRatingString: r.rating.toFixed(1),
    totalRatingsString: formatRatingCount(r.ratingCount),
    costForTwoMessage: `₹${r.costForTwo} for two`,
    isOpen: r.availabilityStatus === 'OPEN',
    deliveryTime: r.deliveryTimeMins,
    slaString: `${r.deliveryTimeMins} MINS`,
    address: `${r.area}, Bengaluru`,
    imageUrl: `https://media-assets.swiggy.com/swiggy/image/upload/RX_THUMBNAIL/IMAGES/VENDOR/${r.id}.jpg`,
  };
}

/** Order-history entry. `orderTotal` is a string; items are a joined string. */
export function serializeOrderSummary(order: Order): Record<string, unknown> {
  return {
    orderId: order.orderId,
    restaurantId: order.restaurantId ?? '',
    restaurantName: order.restaurantName ?? '',
    restaurantAreaName: order.restaurantAddress ?? '',
    orderTotal: String(order.totalAmount),
    orderStatus: order.status,
    orderDeliveryStatus: order.status === 'CONFIRMED' ? 'confirmed' : order.status.toLowerCase(),
    orderType: 'REGULAR',
    orderedItems: order.items.map((i) => `${i.name} (${i.quantity})`).join(','),
    orderedTime: new Date(order.placedAt).toISOString(),
    isActiveOrder: order.status === 'CONFIRMED' || order.status === 'PLACED',
  };
}

// ─── Instamart ──────────────────────────────────────────────────────────────

/**
 * Instamart product. Price is a nested object, stock is
 * `isInStockAndAvailable`, and each variation carries its own rating and SLA.
 */
export function serializeInstamartProduct(product: Product): Record<string, unknown> {
  return {
    displayName: product.name,
    brand: product.brand,
    inStock: product.available,
    isAvail: product.available,
    variations: product.variations.map((v, index) => {
      const variation: Record<string, unknown> = {
        spinId: v.spinId,
        skuId: v.skuId,
        quantityDescription: v.quantityDescription,
        displayName: product.name,
        brandName: product.brand,
        price: {
          mrp: v.mrp,
          offerPrice: v.price,
          unitLevelPrice: v.unitLevelPrice,
        },
        isInStockAndAvailable: v.inStock && v.stockCount > 0,
        imageUrl: `https://media-assets.swiggy.com/swiggy/image/upload/NI_CATALOG/IMAGES/${v.spinId}.png`,
        vegClassifier: 'VEG_CLASSIFIER_VEG',
      };
      // A real catalogue is patchy: rating, sla and the quantity cap are absent
      // on plenty of SKUs. Emitting them uniformly would hide that from clients,
      // so the mock alternates — the parity of the index is arbitrary, the
      // heterogeneity is the point.
      if (index % 2 === 0) {
        variation['rating'] = { value: '4.4', count: '412.9k' };
        variation['sla'] = { value: '17', unit: 'MINS' };
      }
      if (v.stockCount > 0 && index % 2 === 0) {
        const cap = Math.min(v.stockCount, 6);
        variation['maxQuantity'] = cap;
        variation['maxQuantityMessage'] = `Only ${cap} unit(s) of this item can be added per order.`;
      }
      return variation;
    }),
    productId: product.productId,
    parentProductId: `${product.productId}_P`,
    isPromoted: false,
    // Badges only on the products that earned one.
    ...(product.available && product.variations.length > 1
      ? { badges: [{ type: 'BADGE_TYPE_BEST_SELLER', text: 'BESTSELLER', backgroundColor: '#4FA6FE' }] }
      : {}),
  };
}
