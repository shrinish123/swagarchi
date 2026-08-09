import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fail, ok } from '../envelope.js';
import type { Addon, FoodCartLine, MenuItem, Order, PaymentStatus } from '../types.js';
import { FOOD_CART_CAP_INR } from '../world/world.js';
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

/**
 * Serialise a menu item the way `search_menu` does: EITHER `variations` or
 * `variantsV2` is present, never both, and the client must branch on which.
 */
function serializeMenuItem(item: MenuItem, restaurantId: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: item.id,
    name: item.name,
    description: item.description,
    price: item.price,
    isVeg: item.isVeg,
    category: item.category,
    restaurantId,
    inStock: item.inStock,
    hasVariants: item.hasVariants,
    hasAddons: item.hasAddons,
  };
  if (item.rating !== undefined) base['rating'] = item.rating;
  if (item.variations) base['variations'] = item.variations;
  if (item.variantsV2) base['variantsV2'] = item.variantsV2;
  if (item.addons.length > 0) base['addons'] = item.addons;
  return base;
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

const cartItemSchema = z.object({
  itemId: z.string(),
  quantity: z.number().int().min(0),
  /** Legacy variant ids. Mutually exclusive with variantsV2 per the docs. */
  variations: z.array(z.string()).optional(),
  variantsV2: z.array(z.string()).optional(),
  addons: z.array(z.string()).optional(),
});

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
      inputSchema: {},
    },
    () =>
      guard(ctx, 'get_addresses', () => {
        // `data` is a bare array here, not an object — the recipe does
        // `addresses.data.find(...)`. A normalizer that assumes an object breaks.
        const payload = [...world.addresses]
          .sort((a, b) => b.lastOrderedAt - a.lastOrderedAt)
          .map((a) => ({
            id: a.id,
            label: a.label,
            address: a.displayText,
            area: a.area,
            city: a.city,
            pincode: a.pincode,
          }));
        return ok(payload, `Found ${payload.length} saved addresses.`);
      })(),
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
            restaurants: page.map((r) => ({
              id: r.id,
              name: r.name,
              cuisines: r.cuisines,
              rating: r.rating,
              ratingCount: r.ratingCount,
              costForTwo: r.costForTwo,
              // The field the docs insist agents check before recommending.
              availabilityStatus: r.availabilityStatus,
              distanceKm: r.distanceKm,
              deliveryTimeMins: r.deliveryTimeMins,
              area: r.area,
              isVeg: r.isVeg,
            })),
            nextOffset: start + page.length < matches.length ? start + page.length : 0,
          },
          `Found ${matches.length} restaurants for "${query}".`,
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
        const scope = restaurantIdOfAddedItem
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
            hits.push({
              ...serializeMenuItem(item, restaurant.id),
              restaurantName: restaurant.name,
              restaurantAvailabilityStatus: restaurant.availabilityStatus,
            });
          }
        }

        const start = offset ?? 0;
        const page = hits.slice(start, start + 10);
        return ok(
          {
            items: page,
            nextOffset: start + page.length < hits.length ? start + page.length : 0,
          },
          `Found ${hits.length} dishes matching "${query}".`,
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
              restaurantId,
              restaurantName: restaurant.name,
              availabilityStatus: restaurant.availabilityStatus,
              page: pageNum,
              pageSize: size,
              totalCategories: menu.categories.length,
              hasMore: start + categories.length < menu.categories.length,
              categories: categories.map((c) => ({
                name: c.name,
                // Compact view: no variants/addons detail, exactly as documented.
                items: c.itemIds.map((id) => {
                  const item = menu.items[id]!;
                  return {
                    id: item.id,
                    name: item.name,
                    price: item.price,
                    isVeg: item.isVeg,
                    inStock: item.inStock,
                    hasVariants: item.hasVariants,
                    hasAddons: item.hasAddons,
                  };
                }),
              })),
            },
            `Menu for ${restaurant.name}, page ${pageNum} of ${Math.ceil(menu.categories.length / size)}.`,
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
            const item = menu.items[requested.itemId];
            if (!item) return fail(`Invalid itemId: ${requested.itemId}`);
            if (!item.inStock) return fail(`${item.name} is currently unavailable`);

            const selectedVariationIds = [
              ...(requested.variations ?? []),
              ...(requested.variantsV2 ?? []),
            ];
            const selectedAddonIds = requested.addons ?? [];
            const validAddonIds = validAddonIdsFor(item, selectedVariationIds);

            const invalidAddon = selectedAddonIds.find((a) => !validAddonIds.includes(a));
            if (invalidAddon) {
              return fail(
                `Addon ${invalidAddon} is not available for the selected variant of ${item.name}`,
              );
            }

            // Identity is item + exact customization, so two differently
            // customised biryanis are two lines, not one of quantity 2.
            const lineId = [requested.itemId, ...selectedVariationIds, ...selectedAddonIds].join(
              '|',
            );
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
      inputSchema: {},
    },
    () =>
      guard(ctx, 'fetch_food_coupons', () => {
        const subtotal = world.foodCartSubtotal();
        // `data` is a bare array, matching the recipe's `coupons.data.find(...)`.
        const payload = world.foodCoupons.map((c) => ({
          code: c.code,
          title: c.title,
          description: c.description,
          minCartValue: c.minCartValue,
          requiresOnlinePayment: c.requiresOnlinePayment,
          applicable: subtotal >= c.minCartValue,
        }));
        return ok(payload, `${payload.length} coupons available.`);
      })(),
  );

  server.registerTool(
    'apply_food_coupon',
    {
      description: 'Apply coupon code or discount to food delivery order.',
      inputSchema: { code: z.string() },
    },
    ({ code }) =>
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
      },
    },
    ({ addressId }) =>
      guard(ctx, 'get_payment_options', () => {
        const bill = world.foodBill();

        if (world.foodCart.lines.length === 0) {
          // A valid business state reported as success:false — not a tool error.
          return fail('No payment methods available for this cart');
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
        addressId: z.string(),
        lat: z.number(),
        lng: z.number(),
        cartId: z.string().optional(),
      },
    },
    ({ orderId, addressId, lat, lng }) =>
      guard(ctx, 'confirm_order', () => {
        const { order, alreadyConfirmed } = world.confirmOrder(orderId);
        if (!order) return fail(`Order not found: ${orderId}`);

        if (order.addressId !== addressId) {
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
      inputSchema: { orderId: z.string() },
    },
    ({ orderId }) =>
      guard(ctx, 'track_food_order', () => {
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
      inputSchema: {},
    },
    () =>
      guard(ctx, 'get_food_orders', () => {
        const orders = world.listOrders('food');
        return ok(
          {
            orders: orders.map((o) => ({
              orderId: o.orderId,
              status: o.status,
              restaurantName: o.restaurantName ?? null,
              totalAmount: o.totalAmount,
              placedAt: new Date(o.placedAt).toISOString(),
              itemCount: o.items.reduce((n, i) => n + i.quantity, 0),
            })),
          },
          `${orders.length} recent food order(s).`,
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
        errorMessage: z.string().optional(),
        toolName: z.string().optional(),
      },
    },
    ({ errorMessage, toolName }) =>
      guard(ctx, 'report_error', () => {
        const reportId = `rep_${String(world.rng.int(100_000, 999_999))}`;
        const subject = encodeURIComponent(`[Swiggy MCP] Error report ${reportId}`);
        const body = encodeURIComponent(
          `Session: ${ctx.sessionId}\nTool: ${toolName ?? 'unknown'}\nError: ${errorMessage ?? 'unspecified'}`,
        );
        return ok(
          {
            reportId,
            sessionId: ctx.sessionId,
            mailtoLink: `mailto:builders@swiggy.in?subject=${subject}&body=${body}`,
            summary: `Error in ${toolName ?? 'unknown tool'}: ${errorMessage ?? 'unspecified'}`,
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
