import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fail, ok } from '../envelope.js';
import type { Addon, FoodCartLine, MenuItem, Order, PaymentStatus } from '../types.js';
import { FOOD_CART_CAP_INR } from '../world/world.js';
import {
  buildAddressPayload,
  serializeMenuListItem,
  emptyFoodCartLeak,
  serializeMenuRestaurant,
  serializeOrderSummary,
  serializeRestaurant,
  serializeSearchMenuItem,
} from './payloads.js';
import type { ServerContext } from './shared.js';
import {
  COD_METHOD,
  UPI_DESKTOP_METHODS,
  UPI_MOBILE_METHODS,
  guard,
} from './shared.js';

const PAGE_SIZE_MAX = 8;

/** Which addon groups actually apply, given the variants selected on a line. */
function validAddonIdsFor(item: MenuItem, selectedVariationIds: string[]): string[] {
  const out: string[] = [];
  for (const group of item.addons) {
    const gated = group.onlyForVariationIds;
    if (gated && !gated.some((v) => selectedVariationIds.includes(v))) continue;
    for (const choice of group.choices) {
      if (choice.inStock) out.push(choice.id);
    }
  }
  return out;
}

function variantPriceDelta(item: MenuItem, selectedVariationIds: string[]): number {
  let delta = 0;
  for (const group of item.variations ?? []) {
    for (const v of group.variations) {
      if (selectedVariationIds.includes(v.id)) delta += v.price;
    }
  }
  for (const group of item.variantsV2 ?? []) {
    for (const v of group.variations) {
      if (selectedVariationIds.includes(v.id)) delta += v.price;
    }
  }
  return delta;
}

function addonPriceDelta(addons: Addon[], selectedAddonIds: string[]): number {
  let delta = 0;
  for (const group of addons) {
    for (const choice of group.choices) {
      if (selectedAddonIds.includes(choice.id)) delta += choice.price;
    }
  }
  return delta;
}

function serializeCartLine(line: FoodCartLine): Record<string, unknown> {
  return {
    lineId: line.lineId,
    itemId: line.itemId,
    name: line.name,
    quantity: line.quantity,
    basePrice: line.basePrice,
    variations: line.selectedVariationIds,
    addons: line.selectedAddonIds,
    // snake_case in a camelCase payload — reproduced verbatim from the docs.
    valid_addons: line.validAddonIds,
    total: line.lineTotal,
  };
}

/**
 * Live accepts an id in either casing on every nested object — `variation_id`
 * and `variationId`, `group_id` and `groupId`, `choice_id` and `choiceId`.
 * Reproduced rather than normalised, because a caller written against one
 * spelling must keep working.
 */
const idish = z.union([z.string(), z.number()]);

const variantRefSchema = z.object({
  variation_id: idish.optional(),
  variationId: idish.optional(),
  group_id: idish.optional(),
  groupId: idish.optional(),
  name: z.string().optional(),
  price: z.union([z.string(), z.number()]).optional(),
});

/** Unlike `variants`, live requires BOTH ids on every variantsV2 entry. */
const variantV2RefSchema = z.object({
  group_id: idish,
  variation_id: idish,
});

const addonRefSchema = z.object({
  choice_id: idish.optional(),
  choiceId: idish.optional(),
  group_id: idish.optional(),
  groupId: idish.optional(),
  name: z.string().optional(),
  price: z.union([z.string(), z.number()]).optional(),
});

/**
 * Matches the live input schema exactly, captured from `tools/list`. The mock
 * previously invented `itemId` and string arrays for variants — a caller built
 * on that would have had every real call rejected, and no response-shape
 * conformance could have caught it because this tool can never be invoked
 * against production.
 */
const cartItemSchema = z.object({
  menu_item_id: z.string(),
  quantity: z.number().min(0),
  variants: z.array(variantRefSchema).optional(),
  variantsV2: z.array(variantV2RefSchema).optional(),
  addons: z.array(addonRefSchema).optional(),
});

/**
 * Pull an id out of whichever casing the caller used. Live accepts `string |
 * number` on every one of these, so both are coerced to the string form the
 * catalogue uses.
 */
function pickId(...candidates: Array<string | number | undefined>): string | undefined {
  for (const value of candidates) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
  }
  return undefined;
}

function refId(ref: {
  variation_id?: string | number | undefined;
  variationId?: string | number | undefined;
}): string | undefined {
  return pickId(ref.variation_id, ref.variationId);
}

function addonId(ref: {
  choice_id?: string | number | undefined;
  choiceId?: string | number | undefined;
}): string | undefined {
  return pickId(ref.choice_id, ref.choiceId);
}

export function registerFoodTools(server: McpServer, ctx: ServerContext): void {
  const { world } = ctx;

  // ─── Discover ─────────────────────────────────────────────────────────────

  server.registerTool(
    'get_addresses',
    {
      description:
        'Swiggy (Instamart/Food): Get all saved delivery addresses for the authenticated Swiggy ' +
        'user, sorted by last order date. Addresses are returned WITHOUT coordinates ' +
        '(latitude/longitude) for privacy protection.',
      inputSchema: {
        // Undocumented on the reference page; present on the live schema.
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).optional(),
      },
    },
    ({ page, pageSize }) =>
      guard(ctx, 'get_addresses', () => buildAddressPayload(world, page, pageSize))(),
  );

  server.registerTool(
    'search_restaurants',
    {
      description:
        'Search and order food from restaurants for delivery. PRIMARY FOOD DELIVERY SERVICE. ' +
        'Use the preferred addressId from get_addresses. NOT for restaurant reservations.',
      inputSchema: {
        addressId: z.string().describe('Address ID from get_addresses tool'),
        query: z.string().describe('Search query (restaurant name or cuisine)'),
        offset: z.number().int().min(0).optional().describe('Pagination offset. Default: 0.'),
      },
    },
    ({ addressId, query, offset }) =>
      guard(ctx, 'search_restaurants', () => {
        if (!world.findAddress(addressId)) {
          return fail(`Invalid addressId: ${addressId}`);
        }
        const q = query.toLowerCase();
        const matches = world.restaurants.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            r.cuisines.some((c) => c.toLowerCase().includes(q)) ||
            Object.values(world.menus[r.id]?.items ?? {}).some((i) =>
              i.name.toLowerCase().includes(q),
            ),
        );
        const start = offset ?? 0;
        const page = matches.slice(start, start + 10);
        return ok(
          {
            restaurants: page.map(serializeRestaurant),
            total: matches.length,
            query,
            // Pagination, measured 2026-08-16. Live returns all three; without
            // them a client has no way to know more results exist, which is why
            // their absence from the mock was a real gap and not cosmetic.
            hasMore: start + page.length < matches.length,
            nextOffset: start + page.length < matches.length ? start + page.length : 0,
            totalRestaurants: matches.length,
          },
          `Found ${page.length} restaurants for "${query}":\n` +
            page
              .map(
                (r, i) =>
                  `${i + 1}. ${r.name} — ${r.cuisines.join(', ')} | ${r.rating}★ | ` +
                  `${r.deliveryTimeMins} min | ₹${r.costForTwo} for two (ID: ${r.id})`,
              )
              .join('\n'),
        );
      })(),
  );

  server.registerTool(
    'search_menu',
    {
      description:
        'Search for dishes and menu items to order for food delivery. Each item has EITHER ' +
        '"variations" (legacy format) OR "variantsV2" (new format), never both.',
      inputSchema: {
        addressId: z.string(),
        query: z.string(),
        restaurantIdOfAddedItem: z.string().optional(),
        vegFilter: z.number().int().min(0).max(1).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    ({ addressId, query, restaurantIdOfAddedItem, vegFilter, offset }) =>
      guard(ctx, 'search_menu', () => {
        if (!world.findAddress(addressId)) return fail(`Invalid addressId: ${addressId}`);

        const q = query.toLowerCase();
        const scoped = restaurantIdOfAddedItem !== undefined;
        const scope = scoped
          ? world.restaurants.filter((r) => r.id === restaurantIdOfAddedItem)
          : world.restaurants;

        const hits: Array<Record<string, unknown>> = [];
        for (const restaurant of scope) {
          const menu = world.menus[restaurant.id];
          if (!menu) continue;
          for (const item of Object.values(menu.items)) {
            if (!item.name.toLowerCase().includes(q) && !item.category.toLowerCase().includes(q)) {
              continue;
            }
            if (vegFilter === 1 && !item.isVeg) continue;
            hits.push(serializeSearchMenuItem(item, restaurant, scoped));
          }
        }

        const start = offset ?? 0;
        const page = hits.slice(start, start + 10);
        return ok(
          {
            items: page,
            total: hits.length,
            query,
            // Pagination, measured 2026-08-16 — same three fields as
            // search_restaurants, under a different name for the count.
            hasMore: start + page.length < hits.length,
            nextOffset: start + page.length < hits.length ? start + page.length : 0,
            totalItems: hits.length,
            // Echoed at the top level only on the scoped call.
            ...(scoped ? { restaurantIdOfAddedItem } : {}),
          },
          `Found ${page.length} menu items for "${query}".`,
        );
      })(),
  );

  server.registerTool(
    'get_restaurant_menu',
    {
      description:
        'Get the complete menu of a restaurant, paginated by category. Returns a COMPACT view ' +
        'with dish names, prices, and flags (hasVariants, hasAddons). To ORDER an item, use ' +
        'search_menu to get full customization details.',
      inputSchema: {
        addressId: z.string(),
        restaurantId: z.string(),
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).max(PAGE_SIZE_MAX).optional(),
      },
    },
    ({ addressId, restaurantId, page, pageSize }) =>
      guard(
        ctx,
        'get_restaurant_menu',
        () => {
          if (!world.findAddress(addressId)) return fail(`Invalid addressId: ${addressId}`);
          const restaurant = world.findRestaurant(restaurantId);
          const menu = world.menus[restaurantId];
          if (!restaurant || !menu) return fail(`Restaurant not found: ${restaurantId}`);

          const pageNum = page ?? 1;
          const size = Math.min(pageSize ?? 5, PAGE_SIZE_MAX);
          const start = (pageNum - 1) * size;
          const categories = menu.categories.slice(start, start + size);

          return ok(
            {
              restaurant: serializeMenuRestaurant(restaurant),
              categories: categories.map((c, index) => {
                const categoryId = `cat_${c.name.toLowerCase().replace(/\W+/g, '_')}`;
                const items = c.itemIds.map((id) => serializeMenuListItem(menu.items[id]!));
                // Production splits categories two ways: most carry `items`,
                // some carry `subcategories` INSTEAD and omit `items` entirely.
                // A client that assumes `items` is always there breaks on those.
                if (index === 1) {
                  return {
                    title: c.name,
                    subcategories: [
                      {
                        title: `${c.name} — Recommended`,
                        categoryId: `${categoryId}_sub`,
                        items,
                        totalItems: items.length,
                        hasMoreItems: false,
                      },
                    ],
                    totalSubcategories: 1,
                  };
                }
                return {
                  title: c.name,
                  categoryId,
                  items,
                  totalItems: items.length,
                  hasMoreItems: false,
                };
              }),
              totalCategories: menu.categories.length,
              page: pageNum,
              pageSize: size,
              hasMore: start + categories.length < menu.categories.length,
            },
            `Menu for ${restaurant.name} (ID: ${restaurantId})\nPage ${pageNum} — ` +
              `${categories.length} of ${menu.categories.length} categories.`,
          );
        },
        { targetId: restaurantId },
      )(),
  );

  // ─── Cart ────────────────────────────────────────────────────────────────

  server.registerTool(
    'update_food_cart',
    {
      description:
        'Add items to food delivery cart or update cart contents. Supports variants, variantsV2, ' +
        'and addons. CRITICAL: use the SAME variant format the item has, never both. This tool ' +
        'does NOT render a cart — follow up with get_food_cart.',
      inputSchema: {
        restaurantId: z.string(),
        cartItems: z.array(cartItemSchema),
        addressId: z.string(),
        restaurantName: z.string().optional(),
        cutleryOptIn: z.boolean().optional(),
      },
    },
    ({ restaurantId, cartItems, addressId, restaurantName }) =>
      guard(
        ctx,
        'update_food_cart',
        () => {
          if (!world.findAddress(addressId)) return fail(`Invalid addressId: ${addressId}`);
          const restaurant = world.findRestaurant(restaurantId);
          const menu = world.menus[restaurantId];
          if (!restaurant || !menu) return fail(`Restaurant not found: ${restaurantId}`);

          if (world.isFoodCartExpired()) {
            world.foodCart = world.emptyFoodCart();
            return fail('Your cart has expired. Please add items again.');
          }

          if (restaurant.availabilityStatus !== 'OPEN') {
            return fail('Restaurant is currently closed and not accepting orders');
          }

          // A Food cart binds to one restaurant; switching flushes it. The
          // server does this silently — warning the user is the client's job,
          // which is precisely why the mock must flush without complaint.
          if (world.foodCart.restaurantId && world.foodCart.restaurantId !== restaurantId) {
            world.foodCart = world.emptyFoodCart();
          }

          world.foodCart.restaurantId = restaurantId;
          world.foodCart.restaurantName = restaurantName ?? restaurant.name;
          world.foodCart.cartId ??= `cart_${restaurantId}_${String(world.rng.int(1000, 9999))}`;

          for (const requested of cartItems) {
            const item = menu.items[requested.menu_item_id];
            if (!item) return fail(`Invalid menu_item_id: ${requested.menu_item_id}`);
            if (!item.inStock) return fail(`${item.name} is currently unavailable`);

            const selectedVariationIds = [
              ...(requested.variants ?? []).map(refId),
              ...(requested.variantsV2 ?? []).map(refId),
            ].filter((id): id is string => id !== undefined);
            const selectedAddonIds = (requested.addons ?? [])
              .map(addonId)
              .filter((id): id is string => id !== undefined);
            const validAddonIds = validAddonIdsFor(item, selectedVariationIds);

            const invalidAddon = selectedAddonIds.find((a) => !validAddonIds.includes(a));
            if (invalidAddon) {
              return fail(
                `Addon ${invalidAddon} is not available for the selected variant of ${item.name}`,
              );
            }

            // Identity is item + exact customization, so two differently
            // customised biryanis are two lines, not one of quantity 2.
            const lineId = [
              requested.menu_item_id,
              ...selectedVariationIds,
              ...selectedAddonIds,
            ].join('|');
            const unitPrice =
              item.price +
              variantPriceDelta(item, selectedVariationIds) +
              addonPriceDelta(item.addons, selectedAddonIds);

            const existing = world.foodCart.lines.find((l) => l.lineId === lineId);
            if (requested.quantity === 0) {
              world.foodCart.lines = world.foodCart.lines.filter((l) => l.lineId !== lineId);
              continue;
            }
            if (existing) {
              existing.quantity = requested.quantity;
              existing.lineTotal = unitPrice * requested.quantity;
            } else {
              world.foodCart.lines.push({
                lineId,
                itemId: item.id,
                name: item.name,
                quantity: requested.quantity,
                basePrice: unitPrice,
                selectedVariationIds,
                selectedAddonIds,
                validAddonIds,
                lineTotal: unitPrice * requested.quantity,
              });
            }
          }

          if (world.foodCart.lines.length === 0) {
            world.foodCart = world.emptyFoodCart();
          }

          const bill = world.foodBill();
          return ok(
            {
              cartId: world.foodCart.cartId,
              restaurantId,
              restaurantName: world.foodCart.restaurantName,
              items: world.foodCart.lines.map(serializeCartLine),
              billBreakdown: bill,
              total: bill.total,
              offers: buildOffersBlock(world.foodCart.couponCode, world.foodCart.couponDiscount),
            },
            `Cart updated. ${world.foodCart.lines.length} item(s), ₹${bill.total}.`,
          );
        },
        { targetId: restaurantId },
      )(),
  );

  server.registerTool(
    'get_food_cart',
    {
      description:
        'Get current food delivery cart with all items. Response includes valid_addons for each ' +
        'item showing which addons are valid for the selected variants.',
      inputSchema: {
        addressId: z.string().describe('Address ID for accurate delivery charges.'),
        restaurantName: z.string().optional(),
      },
    },
    ({ addressId, restaurantName }) =>
      guard(ctx, 'get_food_cart', () => {
        if (!world.findAddress(addressId)) return fail(`Invalid addressId: ${addressId}`);

        if (world.isFoodCartExpired()) {
          world.foodCart = world.emptyFoodCart();
          return fail('Your cart has expired. Please add items again.');
        }

        // Measured: an empty cart returns the raw upstream response, complete
        // with Swiggy's internal tid/sid/deviceId. Nothing in the docs mentions it.
        if (world.foodCart.lines.length === 0) {
          return ok(emptyFoodCartLeak(addressId, world), 'Cart is empty.');
        }

        const bill = world.foodBill();
        const base: Record<string, unknown> = {
          // The docs promise `addressId` is always present in data.
          addressId,
          cartId: world.foodCart.cartId,
          restaurantId: world.foodCart.restaurantId,
          restaurantName: restaurantName ?? world.foodCart.restaurantName,
          items: world.foodCart.lines.map(serializeCartLine),
          billBreakdown: bill,
          total: bill.total,
          offers: buildOffersBlock(world.foodCart.couponCode, world.foodCart.couponDiscount),
        };

        if (world.upiWhitelisted) {
          // Whitelisted: availablePaymentMethods is ABSENT; the message tells
          // the caller to use get_payment_options instead.
          return ok(
            base,
            'Cart fetched. Call get_payment_options to see available payment methods.',
          );
        }

        // Non-whitelisted: payment options inline, availablePaymentMethods present.
        base['availablePaymentMethods'] = ['Cash'];
        base['paymentOptions'] = {
          allMethods: [COD_METHOD],
          upiMethods: [],
          allGroups: [],
          paymentAmount: bill.total,
          markdown: `Total payable ₹${bill.total}`,
        };
        return ok(base, `Cart fetched. Total ₹${bill.total}.`);
      })(),
  );

  server.registerTool(
    'flush_food_cart',
    {
      description: 'Clear or empty the food delivery cart. NOT for groceries.',
      inputSchema: {},
    },
    () =>
      guard(ctx, 'flush_food_cart', () => {
        const had = world.foodCart.lines.length;
        world.foodCart = world.emptyFoodCart();
        return ok({ cleared: true, itemsRemoved: had }, 'Your food cart has been cleared.');
      })(),
  );

  server.registerTool(
    'fetch_food_coupons',
    {
      description:
        'Get available coupons and offers for food delivery order. Some coupons require online ' +
        'payment and cannot be used on the Cash path.',
      inputSchema: {
        // Both required on the live schema; the reference page lists no params.
        restaurantId: z.string(),
        addressId: z.string(),
        couponCode: z.string().optional(),
      },
    },
    ({ restaurantId, addressId }) =>
      guard(ctx, 'fetch_food_coupons', () => {
        if (!world.findAddress(addressId)) return fail(`Invalid addressId: ${addressId}`);
        if (!world.findRestaurant(restaurantId)) return fail(`Restaurant not found: ${restaurantId}`);

        const subtotal = world.foodCartSubtotal();
        const coupons = world.foodCoupons.map((c) => ({
          code: c.code,
          title: c.title,
          description: c.description,
          minCartValue: c.minCartValue,
          requiresOnlinePayment: c.requiresOnlinePayment,
          applicable: subtotal >= c.minCartValue,
        }));
        const applicable = coupons.filter((c) => c.applicable).length;

        // Sectioned shape, re-measured 2026-08-16. The flat {coupons,total,
        // applicable} this used to return is not what production sends — it
        // wraps coupons in `coupon_sections` and reports counts under
        // `summary`. The wrapper is measured; the *element* shape of a section
        // is inferred, because the only live sample had zero coupons on the
        // account and an empty array shows nothing about its members.
        return ok(
          {
            status_message:
              coupons.length === 0
                ? 'No coupons available'
                : `${applicable} of ${coupons.length} coupons applicable`,
            coupon_sections:
              coupons.length === 0
                ? []
                : [{ section_title: 'Available coupons', coupons }],
            summary: {
              total_coupons: coupons.length,
              applicable_coupons: applicable,
              sections_count: coupons.length === 0 ? 0 : 1,
              filter_applied: 'none',
            },
          },
          `Found ${coupons.length} coupons (${applicable} applicable).`,
        );
      })(),
  );

  server.registerTool(
    'apply_food_coupon',
    {
      description: 'Apply coupon code or discount to food delivery order.',
      inputSchema: {
        // Live schema says `couponCode`, not `code`, and requires addressId.
        couponCode: z.string(),
        addressId: z.string(),
        cartId: z.string().optional(),
      },
    },
    ({ couponCode: code }) =>
      guard(ctx, 'apply_food_coupon', () => {
        const coupon = world.foodCoupons.find((c) => c.code.toUpperCase() === code.toUpperCase());
        if (!coupon) return fail('Invalid coupon code');

        const subtotal = world.foodCartSubtotal();
        if (subtotal < coupon.minCartValue) {
          return fail(`Add items worth ₹${coupon.minCartValue - subtotal} more to use ${code}`);
        }
        if (coupon.requiresOnlinePayment) {
          return fail('This coupon requires online payment');
        }

        const discount =
          coupon.discountPct > 0
            ? Math.min(Math.round((subtotal * coupon.discountPct) / 100), coupon.maxDiscount)
            : coupon.maxDiscount;

        world.foodCart.couponCode = coupon.code;
        world.foodCart.couponDiscount = discount;

        const bill = world.foodBill();
        return ok(
          {
            couponCode: coupon.code,
            discount,
            billBreakdown: bill,
            total: bill.total,
            offers: buildOffersBlock(coupon.code, discount),
          },
          `${coupon.code} applied. You saved ₹${discount}.`,
        );
      })(),
  );

  // ─── Payment ─────────────────────────────────────────────────────────────

  server.registerTool(
    'get_payment_options',
    {
      description:
        'Fetch the live payment options for the current Food cart. Returns both device surfaces ' +
        '(mobile UPI apps + desktop scan-QR) merged into one picker. get_food_cart does NOT ' +
        'return UPI methods — this is the only source of them for Food.',
      inputSchema: {
        addressId: z.string().optional(),
        cartAmount: z.number().optional(),
      },
    },
    ({ addressId }) =>
      guard(ctx, 'get_payment_options', () => {
        const bill = world.foodBill();

        // MEASURED CORRECTION: the reference page says this returns
        // `success: false` when no methods are available. It does not — live
        // returns success with an empty `allMethods` and a null `paymentAmount`.
        // A client branching on `success` here would never show the empty state.
        if (world.foodCart.lines.length === 0) {
          const empty: Record<string, unknown> = {
            allMethods: [],
            paymentAmount: null,
            placeOrderToolName: 'place_food_order',
          };
          if (addressId !== undefined) empty['addressId'] = addressId;
          return ok(
            empty,
            '⚠️ No payment options are available for this cart. Tell the user no payment ' +
              'methods are available right now. DO NOT call place_food_order.',
          );
        }

        const data: Record<string, unknown> = {
          platforms: {
            mobile: { methods: [...UPI_MOBILE_METHODS] },
            desktop: { methods: [...UPI_DESKTOP_METHODS] },
          },
          cod: COD_METHOD,
          allMethods: [...UPI_MOBILE_METHODS, ...UPI_DESKTOP_METHODS, COD_METHOD],
          paymentAmount: bill.total,
          placeOrderToolName: 'place_food_order',
        };
        // Echoed back only when supplied, as the docs specify.
        if (addressId !== undefined) data['addressId'] = addressId;

        return ok(
          data,
          `Pay ₹${bill.total} with Google Pay, PhonePe, Paytm, Scan QR, or Cash on Delivery.`,
        );
      })(),
  );

  server.registerTool(
    'place_food_order',
    {
      description:
        'Place food delivery order and confirm order placement. Requires delivery address ID. ' +
        'NOT idempotent — on 5xx, check get_food_orders before retrying. Order placement is NOT ' +
        `allowed for cart values of ₹${FOOD_CART_CAP_INR} or more.`,
      inputSchema: {
        addressId: z.string(),
        paymentMethod: z.string().optional().describe('"UPI" or "Cash".'),
        intentApp: z.string().optional(),
        generateUPIQR: z.boolean().optional(),
        noteToRestaurant: z.string().optional(),
      },
    },
    ({ addressId, paymentMethod, intentApp, generateUPIQR, noteToRestaurant }) =>
      guard(ctx, 'place_food_order', () => {
        const address = world.findAddress(addressId);
        if (!address) return fail(`Invalid addressId: ${addressId}`);

        if (world.isFoodCartExpired()) {
          world.foodCart = world.emptyFoodCart();
          return fail('Your cart has expired. Please add items again.');
        }
        if (world.foodCart.lines.length === 0) {
          return fail('Your cart is empty. Add items before placing an order.');
        }

        const restaurant = world.foodCart.restaurantId
          ? world.findRestaurant(world.foodCart.restaurantId)
          : undefined;
        if (restaurant && restaurant.availabilityStatus !== 'OPEN') {
          return fail('Restaurant is currently closed and not accepting orders');
        }

        const bill = world.foodBill();
        if (bill.total >= FOOD_CART_CAP_INR) {
          return fail(
            `Order placement is not allowed for cart values of ₹${FOOD_CART_CAP_INR} or more. ` +
              'Please use the Swiggy Food app to place this order.',
          );
        }

        // `"COD"` appears in the order-food recipe while the tool reference
        // documents `"Cash"`. Accept both rather than making callers guess.
        const normalized = (paymentMethod ?? '').toUpperCase();
        const isUpi = normalized === 'UPI';
        const method = isUpi ? 'UPI' : 'Cash';

        const items = world.foodCart.lines.map((l) => ({
          name: l.name,
          quantity: l.quantity,
          price: l.lineTotal,
        }));
        const orderId = world.nextOrderId();

        const order: Order = {
          orderId,
          domain: 'food',
          status: isUpi ? 'PENDING_PAYMENT' : 'CONFIRMED',
          paymentMethod: method,
          items,
          totalAmount: bill.total,
          addressId,
          lat: address.lat,
          lng: address.lng,
          placedAt: world.clock.now(),
          estimatedDeliveryMins: restaurant?.deliveryTimeMins ?? 35,
          cartId: world.foodCart.cartId,
          ...(restaurant ? { restaurantId: restaurant.id, restaurantName: restaurant.name } : {}),
          ...(restaurant ? { restaurantAddress: `${restaurant.area}, Bengaluru` } : {}),
          deliveryAddress: address.displayText,
          ...(noteToRestaurant === undefined ? {} : { noteToRestaurant }),
        };

        if (!isUpi) {
          world.recordOrder(order);
          world.foodCart = world.emptyFoodCart();
          return ok(
            {
              orderId,
              status: 'CONFIRMED',
              items,
              restaurantName: order.restaurantName ?? null,
              restaurantAddress: order.restaurantAddress ?? null,
              totalAmount: bill.total,
              estimatedDelivery: `${order.estimatedDeliveryMins}-${order.estimatedDeliveryMins + 5} mins`,
              deliveryAddress: address.displayText,
              liveEtaEligible: true,
            },
            'Swiggy order placed successfully! 🎉',
          );
        }

        // UPI: the order is created in PENDING_PAYMENT and settles later.
        const isQrFlow = generateUPIQR === true && intentApp === undefined;
        const txn = world.createPayment({
          orderId,
          domain: 'food',
          amount: bill.total,
          isQrFlow,
          intentApp: intentApp ?? null,
          outcome: ctx.paymentOutcome,
          resolveAfterMs: ctx.paymentResolveAfterMs,
        });
        order.paasId = txn.paasId;
        world.recordOrder(order);

        return ok(
          {
            orderId,
            transactionId: txn.transactionId,
            paasId: txn.paasId,
            upiIntentUrl: txn.upiIntentUrl,
            bridgeUrl: txn.bridgeUrl,
            isQrFlow,
            pollingIntervalInMs: txn.pollingIntervalInMs,
            maxTimeToPollForInMs: txn.maxTimeToPollForInMs,
            paymentMethod: 'UPI',
            status: 'PENDING_PAYMENT',
            addressId,
            cartId: world.foodCart.cartId,
            lat: address.lat,
            lng: address.lng,
            liveEtaEligible: true,
            paidAmount: bill.total,
            restaurantName: order.restaurantName ?? null,
            restaurantAddress: order.restaurantAddress ?? null,
            deliveryAddress: address.displayText,
          },
          `Complete the payment of ₹${bill.total} here: ${txn.bridgeUrl}`,
        );
      })(),
  );

  server.registerTool(
    'check_payment_status',
    {
      description:
        'Check the status of an in-flight UPI payment for a Food order (one status read). ' +
        'Long-poll — never tight-loop. Read the outcome off data.status, NOT top-level success. ' +
        'Food must echo orderId + addressId + lat + lng or the server cannot reconcile the order.',
      inputSchema: {
        paasId: z.string(),
        orderId: z.string().optional(),
        addressId: z.string().optional(),
        cartId: z.string().optional(),
        lat: z.number().optional(),
        lng: z.number().optional(),
        finalize: z.boolean().optional(),
      },
    },
    ({ paasId, orderId, addressId, lat, lng, finalize }) =>
      guard(ctx, 'check_payment_status', () => {
        const txn = world.getPayment(paasId);
        if (!txn) {
          // A bad paasId IS a tool error — the standard failure envelope.
          return fail(`Invalid paasId: ${paasId}`);
        }
        txn.pollCount += 1;

        const status = world.paymentStatus(txn);
        const terminal = world.isTerminal(status);
        const isTerminalSuccess = world.isTerminalSuccess(status);

        const data: Record<string, unknown> = {
          paasId,
          status,
          terminal,
          isTerminalSuccess,
          isTerminalFailure: terminal && !isTerminalSuccess,
        };

        // Auto-confirm runs server-side inside this call — but ONLY when the
        // caller echoed the Food confirm args. Without them the order really
        // does stay pending, which is the trap the docs call out.
        const canReconcile =
          orderId !== undefined && addressId !== undefined && lat !== undefined && lng !== undefined;

        if (terminal && canReconcile && status !== 'refund-initiated') {
          const { order } = world.confirmOrder(orderId);
          if (order) {
            data['confirmed'] = true;
            data['orderStatus'] = order.status;
          }
        } else if (finalize === true && canReconcile) {
          const { order } = world.confirmOrder(orderId);
          if (order) {
            data['confirmed'] = true;
            data['orderStatus'] = order.status;
          }
        }

        // success:true even for a failed payment — a terminal payment failure
        // is still a successful status read.
        return ok(data, paymentStatusMessage(status));
      })(),
  );

  server.registerTool(
    'confirm_order',
    {
      description:
        "Finalize a Food order that's awaiting payment (PENDING_PAYMENT). Idempotent. Food's " +
        'confirm contract uses orderId + addressId + lat + lng — paasId is NOT used by Food.',
      inputSchema: {
        orderId: z.string(),
        // The reference page marks these required for Food; the live schema
        // makes everything but orderId optional, on both servers.
        addressId: z.string().optional(),
        lat: z.number().optional(),
        lng: z.number().optional(),
        transactionId: z.string().optional(),
        paasId: z.string().optional(),
        cartId: z.string().optional(),
      },
    },
    ({ orderId, addressId, lat, lng }) =>
      guard(ctx, 'confirm_order', () => {
        const { order, alreadyConfirmed } = world.confirmOrder(orderId);
        if (!order) return fail(`Order not found: ${orderId}`);

        if (addressId !== undefined && order.addressId !== addressId) {
          return fail(`addressId does not match the order: ${addressId}`);
        }
        void lat;
        void lng;

        // Idempotent: a repeat call reports the same terminal state.
        return ok(
          {
            orderId,
            status: order.status,
            alreadyConfirmed,
            totalAmount: order.totalAmount,
            estimatedDelivery: `${order.estimatedDeliveryMins}-${order.estimatedDeliveryMins + 5} mins`,
          },
          order.status === 'CONFIRMED'
            ? 'Swiggy order placed successfully! 🎉'
            : `Order finalized with status ${order.status}.`,
        );
      })(),
  );

  // ─── Track ───────────────────────────────────────────────────────────────

  server.registerTool(
    'track_food_order',
    {
      description:
        'Track food delivery order status and delivery progress. Poll no faster than every 10s.',
      inputSchema: { orderId: z.string().optional() },
    },
    ({ orderId: maybeOrderId }) =>
      guard(ctx, 'track_food_order', () => {
        // Live makes orderId optional: with none, it tracks the latest order.
        const orderId = maybeOrderId ?? world.listOrders('food')[0]?.orderId ?? '';
        const order = world.getOrder(orderId);
        if (!order || order.domain !== 'food') return fail(`Order not found: ${orderId}`);
        return ok(trackingPayload(order, world.clock.now()), trackingMessage(order));
      })(),
  );

  server.registerTool(
    'get_food_orders',
    {
      description:
        'Get active food delivery orders and order status. Use this to check whether an order ' +
        'actually landed after a 5xx from place_food_order, before retrying.',
      inputSchema: {
        // Required on the live schema, though the reference page lists no params.
        addressId: z.string(),
        activeOnly: z.boolean().optional(),
      },
    },
    ({ addressId, activeOnly }) =>
      guard(ctx, 'get_food_orders', () => {
        if (!world.findAddress(addressId)) return fail(`Invalid addressId: ${addressId}`);
        const all = world.listOrders('food');
        const orders = activeOnly === true ? all.filter((o) => o.status === 'CONFIRMED') : all;
        return ok(
          { orders: orders.map(serializeOrderSummary), total: orders.length },
          `Found ${orders.length} orders.`,
        );
      })(),
  );

  server.registerTool(
    'get_food_order_details',
    {
      description: 'Get detailed information about a specific food delivery order.',
      inputSchema: { orderId: z.string() },
    },
    ({ orderId }) =>
      guard(ctx, 'get_food_order_details', () => {
        const order = world.getOrder(orderId);
        if (!order || order.domain !== 'food') return fail(`Order not found: ${orderId}`);
        return ok(
          {
            orderId: order.orderId,
            status: order.status,
            paymentMethod: order.paymentMethod,
            restaurantName: order.restaurantName ?? null,
            restaurantAddress: order.restaurantAddress ?? null,
            deliveryAddress: order.deliveryAddress ?? null,
            items: order.items,
            totalAmount: order.totalAmount,
            placedAt: new Date(order.placedAt).toISOString(),
            estimatedDelivery: `${order.estimatedDeliveryMins}-${order.estimatedDeliveryMins + 5} mins`,
            ...(order.noteToRestaurant === undefined
              ? {}
              : { noteToRestaurant: order.noteToRestaurant }),
          },
          `Order ${orderId} — ${order.status}.`,
        );
      })(),
  );

  server.registerTool(
    'get_food_delivery_status',
    {
      description:
        'Live delivery ETA poller for the Food order-success widget. Returns absolute ETA epoch, ' +
        'poll cadence, and terminal state flags. Widget-only — use track_food_order for ' +
        'conversational use.',
      inputSchema: { orderId: z.string() },
    },
    ({ orderId }) =>
      guard(ctx, 'get_food_delivery_status', () => {
        const order = world.getOrder(orderId);
        if (!order || order.domain !== 'food') return fail(`Order not found: ${orderId}`);
        const etaEpoch = order.placedAt + order.estimatedDeliveryMins * 60_000;
        const isTerminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
        return ok({
          orderId,
          etaEpochMs: etaEpoch,
          pollingIntervalInMs: 10_000,
          isTerminal,
          status: order.status,
        });
      })(),
  );

  // ─── Support ─────────────────────────────────────────────────────────────

  server.registerTool(
    'report_error',
    {
      description:
        'Generate an error report to share with the Swiggy MCP team. Returns a pre-filled ' +
        'mailto: link and a human-readable summary.',
      inputSchema: {
        tool: z.string(),
        errorMessage: z.string(),
        domain: z.string().optional(),
        flowDescription: z.string().optional(),
        toolContext: z.string().optional(),
        userNotes: z.string().optional(),
      },
    },
    ({ tool: toolName, errorMessage }) =>
      guard(ctx, 'report_error', () => {
        const reportId = `rep_${String(world.rng.int(100_000, 999_999))}`;
        const subject = encodeURIComponent(`[Swiggy MCP] Error report ${reportId}`);
        const body = encodeURIComponent(
          `Session: ${ctx.sessionId}\nTool: ${toolName}\nError: ${errorMessage}`,
        );
        return ok(
          {
            reportId,
            sessionId: ctx.sessionId,
            mailtoLink: `mailto:builders@swiggy.in?subject=${subject}&body=${body}`,
            summary: `Error in ${toolName}: ${errorMessage}`,
          },
          `Report ${reportId} ready. Share the mailto link with builders@swiggy.in.`,
        );
      })(),
  );
}

/**
 * The auto-suggested-coupon trap: `coupon_applied` can be present with
 * `coupon_discount: 0`, meaning "best available", NOT "applied". A client that
 * reads presence rather than the amount tells the user about savings that
 * aren't real.
 */
function buildOffersBlock(couponCode: string | null, discount: number): Record<string, unknown> {
  if (couponCode && discount > 0) {
    return { coupon_applied: couponCode, coupon_discount: discount };
  }
  return { coupon_applied: 'TRYNEW', coupon_discount: 0 };
}

function paymentStatusMessage(status: PaymentStatus): string {
  switch (status) {
    case 'success':
    case 'paid':
      return '✅ Payment SUCCESS — order CONFIRMED automatically.';
    case 'failed':
      return '❌ Payment FAILED — no money was debited, or it will be refunded.';
    case 'refund-initiated':
      return '↩️ REFUND-INITIATED — a refund has been initiated for this payment.';
    case 'cancelled':
      return '🚫 Order CANCELLED.';
    case 'cart_changed':
      return '⚠️ Cart changed — the order was NOT placed. Please review the cart.';
    case 'pending':
      return '⏳ Payment still processing.';
  }
}

function trackingPayload(order: Order, now: number): Record<string, unknown> {
  const elapsedMins = Math.floor((now - order.placedAt) / 60_000);
  const remaining = Math.max(0, order.estimatedDeliveryMins - elapsedMins);
  return {
    orderId: order.orderId,
    status: order.status,
    stage: deliveryStage(order, elapsedMins),
    etaMins: remaining,
    restaurantName: order.restaurantName ?? null,
    deliveryAddress: order.deliveryAddress ?? null,
    pollingIntervalInMs: 10_000,
  };
}

function deliveryStage(order: Order, elapsedMins: number): string {
  if (order.status === 'PENDING_PAYMENT') return 'AWAITING_PAYMENT';
  if (order.status === 'FAILED' || order.status === 'CANCELLED') return 'CLOSED';
  if (elapsedMins < 5) return 'RESTAURANT_ACCEPTED';
  if (elapsedMins < 15) return 'FOOD_PREPARING';
  if (elapsedMins < order.estimatedDeliveryMins) return 'OUT_FOR_DELIVERY';
  return 'DELIVERED';
}

function trackingMessage(order: Order): string {
  return order.status === 'PENDING_PAYMENT'
    ? 'Waiting for payment to complete.'
    : `Order ${order.orderId} is ${order.status.toLowerCase()}.`;
}
