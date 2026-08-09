import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import type { MockSwiggy } from '@bawarchi/swiggy-mcp-mock';
import { normalize, normalizeThrown } from '../src/normalize.js';
import { extractOrderRefs, placeOrderSafely } from '../src/place.js';
import { runPaymentFlow, toPlacedUpiOrder } from '../src/payment.js';
import type { SwiggyResult } from '../src/result.js';

/**
 * The kit's guards, driven end to end against the mock's fault scenarios.
 *
 * The unit tests prove the logic. This proves it against a server that actually
 * behaves badly — which is the only place the 5xx-but-placed trap can be
 * reproduced, since production will never do it on demand.
 */

const HOME = 'addr_01HXYZHOME';
const noSleep = (): Promise<void> => Promise.resolve();

interface Session {
  mock: MockSwiggy;
  call: (tool: string, args?: Record<string, unknown>) => Promise<SwiggyResult<unknown>>;
  close: () => Promise<void>;
}

let session: Session | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

async function connect(domain: 'food' | 'instamart'): Promise<Session> {
  const mock = createMock({ seed: 'integration' });
  const server = mock.server(domain);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'kit-integration', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    mock,
    call: async (tool, args = {}) => {
      try {
        return normalize((await client.callTool({ name: tool, arguments: args })) as CallToolResult);
      } catch (err) {
        return normalizeThrown(err);
      }
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function buildCart(s: Session): Promise<void> {
  await s.call('update_food_cart', {
    restaurantId: 'rest_42',
    addressId: HOME,
    cartItems: [{ menu_item_id: 'item_101', quantity: 1 }],
  });
}

async function listOrders(s: Session): Promise<ReturnType<typeof extractOrderRefs>> {
  const result = await s.call('get_food_orders', { addressId: HOME });
  return result.ok ? extractOrderRefs(result.data) : [];
}

describe('placeOrderSafely against the mock — the trap, prevented', () => {
  it('does not place twice when the order landed behind a 503', async () => {
    session = await connect('food');
    await buildCart(session);
    const before = await listOrders(session);
    session.mock.scenario('place-order-5xx-but-placed');

    const outcome = await placeOrderSafely({
      place: () =>
        session!.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' }),
      checkPlaced: () => listOrders(session!),
      knownOrderIds: before.map((o) => o.orderId),
      sleep: noSleep,
    });

    expect(outcome.status).toBe('placed-despite-error');

    // The assertion this whole package exists for: ONE order, not two.
    const after = await listOrders(session);
    expect(after).toHaveLength(1);
  });

  it('shows what a naive agent does with the identical scenario', async () => {
    session = await connect('food');
    session.mock.scenario('place-order-5xx-but-placed');

    // No guard: the call fails, so the agent rebuilds its plan and places again.
    await buildCart(session);
    const first = await session.call('place_food_order', {
      addressId: HOME,
      paymentMethod: 'Cash',
    });
    expect(first.ok).toBe(false);

    await buildCart(session);
    await session.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });

    // Two orders. Same server, same fault — only the guard differs.
    expect(await listOrders(session)).toHaveLength(2);
  });

  it('retries safely when nothing landed', async () => {
    session = await connect('food');
    await buildCart(session);
    session.mock.scenario('place-order-5xx-not-placed');

    const outcome = await placeOrderSafely({
      place: () => session!.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' }),
      checkPlaced: () => listOrders(session!),
      sleep: noSleep,
    });

    expect(outcome.status).toBe('placed');
    expect(await listOrders(session)).toHaveLength(1);
  });

  it('does not verify a terminal domain failure', async () => {
    session = await connect('food');
    // Over the ₹1000 cap — no order exists and never will.
    await session.call('update_food_cart', {
      restaurantId: 'rest_23',
      addressId: HOME,
      cartItems: [{ menu_item_id: 'item_301', quantity: 3 }],
    });

    let checks = 0;
    const outcome = await placeOrderSafely({
      place: () => session!.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' }),
      checkPlaced: async () => {
        checks += 1;
        return listOrders(session!);
      },
      sleep: noSleep,
    });

    expect(outcome.status).toBe('not-placed');
    expect(checks).toBe(0);
  });

  it('works the same way for Instamart checkout', async () => {
    session = await connect('instamart');
    await session.call('update_cart', {
      selectedAddressId: HOME,
      items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
    });
    session.mock.scenario('checkout-5xx-but-placed');

    const outcome = await placeOrderSafely({
      place: () => session!.call('checkout', { addressId: HOME, paymentMethod: 'Cash' }),
      checkPlaced: async () => {
        const r = await session!.call('get_orders', {});
        return r.ok ? extractOrderRefs(r.data) : [];
      },
      sleep: noSleep,
    });

    expect(outcome.status).toBe('placed-despite-error');
    const orders = await session.call('get_orders', {});
    expect(orders.ok && extractOrderRefs(orders.data)).toHaveLength(1);
  });
});

describe('runPaymentFlow against the mock', () => {
  async function placeUpi(s: Session): Promise<ReturnType<typeof toPlacedUpiOrder>> {
    await buildCart(s);
    const placed = await s.call('place_food_order', {
      addressId: HOME,
      paymentMethod: 'UPI',
      intentApp: 'com.phonepe.app',
    });
    if (!placed.ok) throw new Error('expected the order to be created');
    return toPlacedUpiOrder(placed.data);
  }

  it('drives a successful payment to a confirmed order', async () => {
    session = await connect('food');
    const order = await placeUpi(session);
    expect(order).toBeDefined();

    const outcome = await runPaymentFlow({
      order: order!,
      domain: 'food',
      checkStatus: (args) =>
        session!.call('check_payment_status', args) as ReturnType<
          Parameters<typeof runPaymentFlow>[0]['checkStatus']
        >,
      confirmOrder: (args) => session!.call('confirm_order', args),
      sleep: noSleep,
    });

    expect(outcome.status).toBe('paid');
    const details = await session.call('get_food_order_details', { orderId: order!.orderId });
    expect(details.ok && (details.data as { status: string }).status).toBe('CONFIRMED');
  });

  it('leaves a refund-initiated order unplaced and never confirms it', async () => {
    session = await connect('food');
    session.mock.setPaymentOutcome('refund-initiated');
    const order = await placeUpi(session);

    const outcome = await runPaymentFlow({
      order: order!,
      domain: 'food',
      checkStatus: (args) =>
        session!.call('check_payment_status', args) as ReturnType<
          Parameters<typeof runPaymentFlow>[0]['checkStatus']
        >,
      confirmOrder: (args) => session!.call('confirm_order', args),
      sleep: noSleep,
    });

    expect(outcome.status).toBe('refund-initiated');
    const details = await session.call('get_food_order_details', { orderId: order!.orderId });
    expect(details.ok && (details.data as { status: string }).status).not.toBe('CONFIRMED');
  });

  it('polls until the payment settles rather than giving up on the first pending', async () => {
    const { manualClock } = await import('@bawarchi/swiggy-mcp-mock');
    const clock = manualClock();
    const mock = createMock({ seed: 'poll', clock, paymentResolveAfterMs: 12_000 });
    const server = mock.server('food');
    const [c, srv] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'poll', version: '0.0.0' });
    await Promise.all([server.connect(srv), client.connect(c)]);

    const call = async (tool: string, args: Record<string, unknown>): Promise<SwiggyResult<unknown>> =>
      normalize((await client.callTool({ name: tool, arguments: args })) as CallToolResult);

    await call('update_food_cart', {
      restaurantId: 'rest_42',
      addressId: HOME,
      cartItems: [{ menu_item_id: 'item_101', quantity: 1 }],
    });
    const placed = await call('place_food_order', {
      addressId: HOME,
      paymentMethod: 'UPI',
      intentApp: 'com.phonepe.app',
    });
    const order = toPlacedUpiOrder(placed.ok ? placed.data : undefined)!;

    const outcome = await runPaymentFlow({
      order,
      domain: 'food',
      checkStatus: (args) => call('check_payment_status', args) as never,
      confirmOrder: (args) => call('confirm_order', args),
      // Advance the mock's clock exactly as the flow sleeps, so the scripted
      // settlement time is reached through real polling rather than by luck.
      sleep: (ms) => {
        clock.advance(ms);
        return Promise.resolve();
      },
      now: () => clock.now(),
    });

    expect(outcome.status).toBe('paid');
    expect(outcome.polls).toBeGreaterThan(1);

    await client.close();
    await server.close();
  });
});
