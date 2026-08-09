import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { fail, ok } from '../envelope.js';
import type { Order, PaymentStatus } from '../types.js';
import { INSTAMART_MIN_ORDER_INR } from '../world/world.js';
import { buildAddressPayload, serializeInstamartProduct } from './payloads.js';
import type { ServerContext } from './shared.js';
import { COD_METHOD, UPI_DESKTOP_METHODS, UPI_MOBILE_METHODS, guard } from './shared.js';

/** Matches the live input schema: required spinId + quantity, optional skuId. */
const cartItemSchema = z.object({
  spinId: z.string(),
  skuId: z.string().optional(),
  quantity: z.number().min(0),
});

export function registerInstamartTools(server: McpServer, ctx: ServerContext): void {
  const { world } = ctx;

  /** Instamart gates several tools on address serviceability. */
  const serviceabilityGuard = (addressId: string): string | undefined => {
    const address = world.findAddress(addressId);
    if (!address) return `Invalid addressId: ${addressId}`;
    if (!address.instamartServiceable) return 'We do not deliver to this address yet';
    return undefined;
  };

  // ─── Discover ─────────────────────────────────────────────────────────────

  server.registerTool(
    'get_addresses',
    {
      description:
        'Swiggy (Instamart/Food): Get all saved delivery addresses for the authenticated Swiggy ' +
        'user, sorted by last order date. Returned WITHOUT coordinates for privacy protection.',
      inputSchema: {
        page: z.number().int().min(1).optional(),
        pageSize: z.number().int().min(1).optional(),
      },
    },
    ({ page, pageSize }) =>
      guard(ctx, 'get_addresses', () =>
        // Instamart adds imWidgetV2Eligible; the Food server does not.
        buildAddressPayload(world, page, pageSize, { imWidgetV2Eligible: true }),
      )(),
  );

  server.registerTool(
    'search_products',
    {
      description:
        'Search for products available at the selected address. Returns products with their ' +
        'variants (pack sizes). ALWAYS search first to see available variants, then ask which ' +
        'variant the user wants before adding to cart.',
      inputSchema: {
        addressId: z.string(),
        query: z.string(),
        offset: z.number().int().min(0).optional(),
      },
    },
    ({ addressId, query, offset }) =>
      guard(ctx, 'search_products', () => {
        const problem = serviceabilityGuard(addressId);
        if (problem) return fail(problem);

        const q = query.toLowerCase();
        const direct = world.products.filter(
          (p) => p.name.toLowerCase().includes(q) || p.brand.toLowerCase().includes(q),
        );
        // "Similar" = same category, not a direct name match. Mirrors the
        // upstream "Related Products" divider the docs describe.
        const similar = world.products.filter(
          (p) =>
            !direct.includes(p) &&
            direct.some((d) => d.category === p.category) &&
            !p.name.toLowerCase().includes(q),
        );

        const start = offset ?? 0;
        const page = direct.slice(start, start + 10);

        // Remember what the caller saw — the stock-out fault flips one of these
        // so the failure is a genuine read-then-write race.
        for (const p of page) for (const v of p.variations) world.seenSpinIds.add(v.spinId);

        const data: Record<string, unknown> = {
          nextOffset: start + page.length < direct.length ? String(start + page.length) : '0',
          products: page.map(serializeInstamartProduct),
        };
        // `similarProducts` is present ONLY when similar items exist — its
        // absence is meaningful, so we never emit an empty array.
        if (similar.length > 0) {
          data['similarProducts'] = similar.slice(0, 5).map(serializeInstamartProduct);
        }

        return ok(data, `Found ${direct.length} products for "${query}".`);
      })(),
  );

  server.registerTool(
    'your_go_to_items',
    {
      description:
        "Fetch the user's Your Go To Items (frequently or recently ordered items) for the " +
        'selected delivery address. One call replaces 3-5 searches for a returning user.',
      inputSchema: {
        addressId: z.string(),
        offset: z.number().int().min(0).optional(),
      },
    },
    ({ addressId, offset }) =>
      guard(ctx, 'your_go_to_items', () => {
        const problem = serviceabilityGuard(addressId);
        if (problem) return fail(problem);

        const items = world.goToProducts();
        const start = offset ?? 0;
        const page = items.slice(start, start + 10);
        for (const p of page) for (const v of p.variations) world.seenSpinIds.add(v.spinId);

        return ok(
          {
            nextOffset: start + page.length < items.length ? String(start + page.length) : '0',
            products: page.map(serializeInstamartProduct),
          },
          `Found ${page.length} Your Go To Items.`,
        );
      })(),
  );

  // ─── Cart ────────────────────────────────────────────────────────────────

  server.registerTool(
    'update_cart',
    {
      description:
        'Swiggy Instamart (Grocery): Update the cart with items. REPLACES the entire cart with ' +
        'the provided items. Use addressId from get_addresses.',
      inputSchema: {
        selectedAddressId: z.string(),
        items: z.array(cartItemSchema),
      },
    },
    ({ selectedAddressId, items }) =>
      guard(ctx, 'update_cart', () => {
        const problem = serviceabilityGuard(selectedAddressId);
        if (problem) return fail(problem);

        if (world.isInstamartCartExpired()) {
          world.instamartCart = world.emptyInstamartCart();
          return fail('Your cart has expired. Please add items again.');
        }

        // The cart binds to an address; a silent switch would let cross-address
        // SKU mismatches through, which is what clear_cart-first prevents.
        if (
          world.instamartCart.addressId &&
          world.instamartCart.addressId !== selectedAddressId &&
          world.instamartCart.lines.length > 0
        ) {
          return fail(
            'Cart is bound to a different delivery address. Clear the cart before switching.',
          );
        }

        const lines = [];
        for (const requested of items) {
          if (requested.quantity === 0) continue;
          const hit = world.findProductBySpinId(requested.spinId);
          if (!hit) return fail(`Invalid spinId: ${requested.spinId}`);

          const variation = hit.product.variations[hit.variationIndex]!;
          if (!variation.inStock || variation.stockCount <= 0) {
            return fail(`${hit.product.name} (${variation.quantityDescription}) is out of stock`);
          }
          if (requested.quantity > variation.stockCount) {
            return fail(
              `Only ${variation.stockCount} units of ${hit.product.name} ` +
                `(${variation.quantityDescription}) are available`,
            );
          }

          lines.push({
            spinId: variation.spinId,
            skuId: variation.skuId,
            name: hit.product.name,
            quantityDescription: variation.quantityDescription,
            quantity: requested.quantity,
            unitPrice: variation.price,
            lineTotal: variation.price * requested.quantity,
          });
        }

        // Replace semantics — unlike Food's update, which upserts lines.
        world.instamartCart.lines = lines;
        world.instamartCart.addressId = selectedAddressId;
        if (lines.length === 0) world.instamartCart = world.emptyInstamartCart();

        const bill = world.instamartBill();
        return ok(
          {
            addressId: selectedAddressId,
            items: world.instamartCart.lines,
            billBreakdown: bill,
            total: bill.total,
            availablePaymentMethods: ['Cash'],
          },
          `Cart updated. ${world.instamartCart.lines.length} item(s), ₹${bill.total}.`,
        );
      })(),
  );

  server.registerTool(
    'get_cart',
    {
      description:
        'Swiggy Instamart (Grocery): Get the current cart with all items and bill breakdown. ' +
        'Response includes availablePaymentMethods — show only what is in the response.',
      inputSchema: {},
    },
    () =>
      guard(ctx, 'get_cart', () => {
        if (world.isInstamartCartExpired()) {
          world.instamartCart = world.emptyInstamartCart();
          return fail('Your cart has expired. Please add items again.');
        }

        const bill = world.instamartBill();
        const empty = world.instamartCart.lines.length === 0;
        return ok(
          {
            // A string, not a number — production returns it that way.
            cartTotalAmount: String(bill.total),
            items: world.instamartCart.lines,
            billBreakdown: {
              lineItems: empty
                ? []
                : [
                    { label: 'Item Total', value: String(bill.subtotal) },
                    { label: 'Delivery Fee', value: String(bill.deliveryFee) },
                    { label: 'Handling Fee', value: String(bill.handlingFee) },
                  ],
              toPay: { label: 'To Pay', value: String(bill.total) },
            },
            cartAbsent: empty,
          },
          empty
            ? 'Your Instamart cart is empty. Add items with update_cart using a valid addressId.'
            : `Cart has ${world.instamartCart.lines.length} item(s). Total ₹${bill.total}.`,
        );
      })(),
  );

  server.registerTool(
    'clear_cart',
    {
      description: 'Clear (remove all items from) the Instamart cart.',
      inputSchema: {},
    },
    () =>
      guard(ctx, 'clear_cart', () => {
        const had = world.instamartCart.lines.length;
        world.instamartCart = world.emptyInstamartCart();
        return ok({ cleared: true, itemsRemoved: had }, 'Your Instamart cart has been cleared.');
      })(),
  );



  // ─── Payment ─────────────────────────────────────────────────────────────

  server.registerTool(
    'get_payment_options',
    {
      description:
        'Fetch the live payment options for the current Instamart cart. Returns both device ' +
        'surfaces merged into one picker.',
      inputSchema: { addressId: z.string().optional(), cartAmount: z.number().optional() },
    },
    ({ addressId }) =>
      guard(ctx, 'get_payment_options', () => {
        if (world.instamartCart.lines.length === 0) {
          return fail('No payment methods available for this cart');
        }
        const bill = world.instamartBill();
        const data: Record<string, unknown> = {
          platforms: {
            mobile: { methods: [...UPI_MOBILE_METHODS] },
            desktop: { methods: [...UPI_DESKTOP_METHODS] },
          },
          cod: COD_METHOD,
          allMethods: [...UPI_MOBILE_METHODS, ...UPI_DESKTOP_METHODS, COD_METHOD],
          paymentAmount: bill.total,
          placeOrderToolName: 'checkout',
          // Instamart-only flag; absent on the Food server.
          imWidgetV2Eligible: true,
        };
        if (addressId !== undefined) data['addressId'] = addressId;
        return ok(data, `Pay ₹${bill.total} with UPI or Cash on Delivery.`);
      })(),
  );

  server.registerTool(
    'checkout',
    {
      description:
        'Swiggy Instamart (Grocery): Place and confirm the grocery order. NOT idempotent — on ' +
        '5xx, check get_orders before retrying.',
      inputSchema: {
        addressId: z.string(),
        paymentMethod: z.string().optional().describe('"UPI" or "Cash". Cash auto-defaults.'),
        intentApp: z.string().optional(),
        generateUPIQR: z.boolean().optional(),
      },
    },
    ({ addressId, paymentMethod, intentApp, generateUPIQR }) =>
      guard(ctx, 'checkout', () => {
        const problem = serviceabilityGuard(addressId);
        if (problem) return fail(problem);
        const address = world.findAddress(addressId)!;

        if (world.isInstamartCartExpired()) {
          world.instamartCart = world.emptyInstamartCart();
          return fail('Your cart has expired. Please add items again.');
        }
        if (world.instamartCart.lines.length === 0) {
          return fail('Your cart is empty. Add items before checking out.');
        }

        const bill = world.instamartBill();
        if (bill.subtotal < INSTAMART_MIN_ORDER_INR) {
          return fail(`Minimum order value of ₹${INSTAMART_MIN_ORDER_INR} not met`);
        }

        const normalized = (paymentMethod ?? '').toUpperCase();
        const isUpi = normalized === 'UPI';
        const orderId = world.nextOrderId();
        const items = world.instamartCart.lines.map((l) => ({
          name: `${l.name} (${l.quantityDescription})`,
          quantity: l.quantity,
          price: l.lineTotal,
        }));

        const order: Order = {
          orderId,
          domain: 'instamart',
          status: isUpi ? 'PENDING_PAYMENT' : 'CONFIRMED',
          paymentMethod: isUpi ? 'UPI' : 'Cash',
          items,
          totalAmount: bill.total,
          addressId,
          lat: address.lat,
          lng: address.lng,
          placedAt: world.clock.now(),
          // Instamart quick-commerce ETA.
          estimatedDeliveryMins: 14,
          deliveryAddress: address.displayText,
        };

        if (!isUpi) {
          world.recordOrder(order);
          world.instamartCart = world.emptyInstamartCart();
          return ok(
            {
              orderId,
              status: 'CONFIRMED',
              paymentMethod: 'Cash',
              cartTotal: bill.total,
            },
            'Instamart order placed successfully! 🛒',
          );
        }

        const isQrFlow = generateUPIQR === true && intentApp === undefined;
        const txn = world.createPayment({
          orderId,
          domain: 'instamart',
          amount: bill.total,
          isQrFlow,
          intentApp: intentApp ?? null,
          outcome: ctx.paymentOutcome,
          resolveAfterMs: ctx.paymentResolveAfterMs,
        });
        order.paasId = txn.paasId;
        world.recordOrder(order);

        // Note the flatter payload than Food's: no addressId/lat/lng echoed,
        // because Instamart's confirm_order takes orderId + paasId instead.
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
          },
          `Complete the payment of ₹${bill.total} here: ${txn.bridgeUrl}`,
        );
      })(),
  );

  server.registerTool(
    'check_payment_status',
    {
      description:
        'Check the status of an in-flight UPI payment for an Instamart order (one status read). ' +
        'Long-poll — never tight-loop. Read the outcome off data.status.',
      inputSchema: {
        paasId: z.string(),
        orderId: z.string().optional(),
        // Live accepts the Food-style echo args here too, even though
        // Instamart reconciles from paasId alone.
        addressId: z.string().optional(),
        cartId: z.string().optional(),
        lat: z.number().optional(),
        lng: z.number().optional(),
        finalize: z.boolean().optional(),
      },
    },
    ({ paasId, orderId, finalize }) =>
      guard(ctx, 'check_payment_status', () => {
        const txn = world.getPayment(paasId);
        if (!txn) return fail(`Invalid paasId: ${paasId}`);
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

        // Instamart reconciles from paasId alone — no lat/lng echo needed,
        // which is exactly where its contract diverges from Food's.
        const targetOrderId = orderId ?? txn.orderId;
        if ((terminal && status !== 'refund-initiated') || finalize === true) {
          const { order } = world.confirmOrder(targetOrderId);
          if (order) {
            data['confirmed'] = true;
            data['orderStatus'] = order.status;
          }
        }

        return ok(data, paymentStatusMessage(status));
      })(),
  );

  server.registerTool(
    'confirm_order',
    {
      description:
        "Finalize an Instamart order that's awaiting payment (PENDING_PAYMENT). Idempotent. " +
        'Instamart uses orderId + paasId — unlike Food, which uses addressId + lat + lng.',
      inputSchema: {
        orderId: z.string(),
        // Live makes paasId optional here too, despite the documented contract.
        paasId: z.string().optional(),
        transactionId: z.string().optional(),
        addressId: z.string().optional(),
        cartId: z.string().optional(),
        lat: z.number().optional(),
        lng: z.number().optional(),
      },
    },
    ({ orderId, paasId: maybePaasId }) =>
      guard(ctx, 'confirm_order', () => {
        const paasId = maybePaasId ?? world.findPaymentByOrderId(orderId)?.paasId ?? '';
        const txn = world.getPayment(paasId);
        if (!txn) return fail(`Invalid paasId: ${paasId}`);
        if (txn.orderId !== orderId) {
          return fail(`paasId ${paasId} does not belong to order ${orderId}`);
        }

        const { order, alreadyConfirmed } = world.confirmOrder(orderId);
        if (!order) return fail(`Order not found: ${orderId}`);

        return ok(
          {
            orderId,
            paasId,
            status: order.status,
            alreadyConfirmed,
            cartTotal: order.totalAmount,
          },
          order.status === 'CONFIRMED'
            ? 'Instamart order placed successfully! 🛒'
            : `Order finalized with status ${order.status}.`,
        );
      })(),
  );

  // ─── Track ───────────────────────────────────────────────────────────────

  server.registerTool(
    'track_order',
    {
      description:
        'Track Swiggy Instamart order status in real-time. Poll no faster than every 10s.',
      inputSchema: {
        orderId: z.string(),
        // Both required on the live schema, though the reference page omits them.
        lat: z.number(),
        lng: z.number(),
      },
    },
    ({ orderId }) =>
      guard(ctx, 'track_order', () => {
        const order = world.getOrder(orderId);
        if (!order || order.domain !== 'instamart') return fail(`Order not found: ${orderId}`);
        const elapsedMins = Math.floor((world.clock.now() - order.placedAt) / 60_000);
        return ok(
          {
            orderId,
            status: order.status,
            stage: instamartStage(order, elapsedMins),
            etaMins: Math.max(0, order.estimatedDeliveryMins - elapsedMins),
            deliveryAddress: order.deliveryAddress ?? null,
            pollingIntervalInMs: 10_000,
          },
          `Order ${orderId} is ${order.status.toLowerCase()}.`,
        );
      })(),
  );

  server.registerTool(
    'get_orders',
    {
      description:
        'Swiggy Instamart order history. Use this to check whether an order actually landed ' +
        'after a 5xx from checkout, before retrying.',
      inputSchema: {
        count: z.number().int().min(1).optional(),
        orderType: z.string().optional(),
        activeOnly: z.boolean().optional(),
      },
    },
    ({ count }) =>
      guard(ctx, 'get_orders', () => {
        const orders = world.listOrders('instamart', count ?? 10);
        return ok(
          {
            orders: orders.map((o) => ({
              orderId: o.orderId,
              status: o.status,
              orderTotal: String(o.totalAmount),
              orderedTime: new Date(o.placedAt).toISOString(),
              itemCount: o.items.reduce((n, i) => n + i.quantity, 0),
            })),
            hasMore: false,
          },
          `Found ${orders.length} orders from the last 15 days.`,
        );
      })(),
  );


  server.registerTool(
    'get_delivery_status',
    {
      description:
        'Swiggy Instamart: Live delivery ETA poller for the order-success widget. Widget-only — ' +
        'use track_order for conversational use.',
      inputSchema: { orderId: z.string(), addressId: z.string() },
    },
    ({ orderId }) =>
      guard(ctx, 'get_delivery_status', () => {
        const order = world.getOrder(orderId);
        if (!order || order.domain !== 'instamart') return fail(`Order not found: ${orderId}`);
        return ok({
          orderId,
          etaEpochMs: order.placedAt + order.estimatedDeliveryMins * 60_000,
          pollingIntervalInMs: 10_000,
          isTerminal: order.status === 'DELIVERED' || order.status === 'CANCELLED',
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
          `Report ${reportId} ready.`,
        );
      })(),
  );
}

function instamartStage(order: Order, elapsedMins: number): string {
  if (order.status === 'PENDING_PAYMENT') return 'AWAITING_PAYMENT';
  if (order.status === 'FAILED' || order.status === 'CANCELLED') return 'CLOSED';
  if (elapsedMins < 2) return 'ORDER_CONFIRMED';
  if (elapsedMins < 6) return 'PICKING';
  if (elapsedMins < order.estimatedDeliveryMins) return 'OUT_FOR_DELIVERY';
  return 'DELIVERED';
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
