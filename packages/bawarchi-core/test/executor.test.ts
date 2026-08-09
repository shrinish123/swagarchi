import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import type { MockSwiggy } from '@bawarchi/swiggy-mcp-mock';
import { normalize } from '@bawarchi/swiggy-kit';
import type { SwiggyResult } from '@bawarchi/swiggy-kit';
import type { SwiggyCall } from '../src/agent.js';
import { foodCartToSnapshot } from '../src/cart.js';
import { OrderExecutor } from '../src/executor.js';
import type { ExecutionOutcome, ExecutorEvent } from '../src/executor.js';
import { ConfirmationGate } from '../src/gate.js';
import type { ConfirmationToken } from '../src/gate.js';
import { createProposal } from '../src/proposal.js';
import type { CartSnapshot, ProposedAction } from '../src/proposal.js';
import type { RecordedOrder } from '../src/db/store.js';
import { TrajectoryRecorder, checkInvariants, recordGateAudit } from '../src/trajectory.js';

/**
 * The executor, branch by branch.
 *
 * Each Swiggy failure mode maps to exactly one outcome, and most of them exist
 * because getting them wrong charges someone twice or not at all. Scripting
 * the calls makes every branch reachable; the final test runs the whole
 * pipeline against the real mock to prove the pieces also compose.
 */

const HOME = 'addr_home';
const USER = 'user_digest_1';

const CART: CartSnapshot = {
  restaurantId: 'rest_42',
  lines: [{ id: 'item_1', name: 'Biryani', quantity: 1, linePaise: 32_000 }],
  totalPaise: 32_000,
};

function ok(data: unknown): SwiggyResult<unknown> {
  return { ok: true, data, message: 'ok', source: 'structuredContent', raw: {} as never };
}

function err(msg: string, retriable: boolean): SwiggyResult<unknown> {
  return {
    ok: false,
    error: { code: 'UNKNOWN', message: msg, reportId: undefined, retriable, httpStatus: undefined },
    source: 'toolError',
    raw: {} as never,
  };
}

/** The Food cart payload whose snapshot equals CART, so hashes agree. */
const CART_PAYLOAD = {
  restaurantId: 'rest_42',
  items: [{ itemId: 'item_1', name: 'Biryani', quantity: 1, total: 320 }],
  billBreakdown: { total: 320 },
};

const UPI_PAYLOAD = {
  orderId: 'ORD-1',
  paasId: 'PAAS-1',
  bridgeUrl: 'https://pay.example/x',
  isQrFlow: true,
  pollingIntervalInMs: 10,
  maxTimeToPollForInMs: 1_000,
  addressId: HOME,
  lat: 12.9,
  lng: 77.6,
};

/**
 * Scripted Swiggy: per-tool queues of responses (last one repeats), plus a log
 * of every call in order. `Error` entries make the call reject.
 */
function scriptSwiggy(script: Record<string, Array<SwiggyResult<unknown> | Error>>) {
  const queues = new Map(Object.entries(script).map(([k, v]) => [k, [...v]]));
  const log: string[] = [];
  const call: SwiggyCall = (_domain, tool) => {
    log.push(tool);
    const queue = queues.get(tool);
    if (!queue || queue.length === 0) {
      return Promise.resolve(err(`unscripted tool: ${tool}`, false));
    }
    const next = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(next);
  };
  return { call, log };
}

interface Rig {
  executor: OrderExecutor;
  gate: ConfirmationGate;
  proposal: ProposedAction;
  token: ConfirmationToken;
  orders: RecordedOrder[];
  events: ExecutorEvent[];
  log: string[];
  recorder: TrajectoryRecorder;
}

/** Gate + confirmed token + executor, wired to a scripted Swiggy. */
function rig(script: Record<string, Array<SwiggyResult<unknown> | Error>>): Rig {
  let t = 1_000_000;
  const clock = () => (t += 11_000);
  const recorder = new TrajectoryRecorder('exec-test', clock);
  const gate = new ConfirmationGate({ onAudit: recordGateAudit(recorder) });

  const proposal = gate.propose(
    createProposal({
      id: 'prop_1',
      actorId: USER,
      kind: 'food_order',
      summary: 'Biryani from Paradise',
      addressId: HOME,
      cart: CART,
      now: Date.now(),
    }),
  );
  recorder.record({
    kind: 'proposal',
    proposalId: proposal.id,
    cartHash: proposal.cartHash,
    totalPaise: CART.totalPaise,
  });

  const confirmed = gate.confirm(
    proposal.id,
    { kind: 'affirmative', via: 'button', evidence: 'tapped yes' },
    USER,
  );
  if (!confirmed.ok) throw new Error('setup: confirm failed');

  const { call, log } = scriptSwiggy(script);
  const orders: RecordedOrder[] = [];
  const events: ExecutorEvent[] = [];
  let n = 0;

  // Fine-grained clock for the payment loop: with a no-op sleep, the poll
  // window must be consumed by the clock, not by real time.
  let paymentClock = 0;
  const executor = new OrderExecutor({
    call,
    gate,
    orders: { recordOrder: (o) => orders.push(o) },
    recorder,
    onEvent: (e) => events.push(e),
    sleep: () => Promise.resolve(),
    now: () => (paymentClock += 100),
    newOrderRowId: () => `row_${++n}`,
  });

  return { executor, gate, proposal, token: confirmed.token, orders, events, log, recorder };
}

function run(r: Rig): Promise<ExecutionOutcome> {
  return r.executor.execute(r.token, r.proposal, { method: 'UPI' });
}

// A successful UPI run needs: cart re-read, payment options, baseline orders,
// placement, then the payment poll.
function happyScript(): Record<string, Array<SwiggyResult<unknown> | Error>> {
  return {
    get_food_cart: [ok(CART_PAYLOAD)],
    get_payment_options: [ok({ allMethods: [{ id: 'gpay://upi/' }] })],
    get_food_orders: [ok({ orders: [{ orderId: 'OLD-1', orderStatus: 'DELIVERED' }] })],
    place_food_order: [ok(UPI_PAYLOAD)],
    check_payment_status: [
      ok({ paasId: 'PAAS-1', status: 'success', terminal: true, confirmed: true }),
    ],
  };
}

afterEach(() => undefined);

// ─── the happy path ─────────────────────────────────────────────────────────

describe('ordering end to end (scripted)', () => {
  it('places, pays, and reports ordered', async () => {
    const r = rig(happyScript());
    const outcome = await run(r);

    expect(outcome).toEqual({ status: 'ordered', orderId: 'ORD-1', paid: true, confirmed: true });
    expect(r.orders).toEqual([
      expect.objectContaining({
        proposalId: 'prop_1',
        outcome: 'placed',
        swiggyOrderId: 'ORD-1',
        totalPaise: 32_000,
      }),
    ]);
  });

  it('hands the user the payment link before polling, never a homemade QR', async () => {
    const r = rig(happyScript());
    await run(r);

    const link = r.events.find((e) => e.phase.kind === 'payment-link');
    expect(link).toBeDefined();
    expect(link!.phase).toMatchObject({
      order: expect.objectContaining({ bridgeUrl: 'https://pay.example/x' }),
    });

    // And the link event precedes any payment poll event.
    const kinds = r.events.map((e) => e.phase.kind);
    expect(kinds.indexOf('payment-link')).toBeLessThan(kinds.lastIndexOf('payment'));
  });

  it('reads the cart before spending anything', async () => {
    const r = rig(happyScript());
    await run(r);
    expect(r.log[0]).toBe('get_food_cart');
    expect(r.log.indexOf('place_food_order')).toBeGreaterThan(r.log.indexOf('get_food_orders'));
  });

  it('emits a trajectory the invariant linter accepts', async () => {
    const r = rig(happyScript());
    await run(r);

    // Non-vacuity: the run must actually contain the order call and the
    // confirmation, or a green result proves nothing.
    const kinds = r.recorder.trajectory.events.map((e) => e.kind);
    expect(kinds).toContain('confirmation');
    const tools = r.recorder.trajectory.events.flatMap((e) =>
      e.kind === 'tool_call' ? [e.tool] : [],
    );
    expect(tools).toContain('place_food_order');

    expect(checkInvariants(r.recorder.trajectory)).toEqual([]);
  });

  it('places a Cash order without a payment loop', async () => {
    const script = happyScript();
    script['place_food_order'] = [ok({ orderId: 'ORD-2', status: 'CONFIRMED' })];
    const r = rig(script);

    const outcome = await r.executor.execute(r.token, r.proposal, { method: 'Cash' });

    expect(outcome).toEqual({ status: 'ordered', orderId: 'ORD-2', paid: false, confirmed: true });
    expect(r.log).not.toContain('check_payment_status');
  });
});

// ─── the gate still governs ─────────────────────────────────────────────────

describe('the gate inside the executor', () => {
  it('refuses to place when the cart drifted after the yes', async () => {
    const script = happyScript();
    script['get_food_cart'] = [
      ok({
        ...CART_PAYLOAD,
        items: [{ itemId: 'item_1', name: 'Biryani', quantity: 3, total: 960 }],
        billBreakdown: { total: 960 },
      }),
    ];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome.status).toBe('cart-drifted');
    // Zero write calls: the drift was caught before any money moved.
    expect(r.log).toEqual(['get_food_cart']);
    expect(r.orders).toEqual([]);
  });

  it('spends the token exactly once', async () => {
    const r = rig(happyScript());
    await run(r);

    const again = await run(r);
    expect(again).toMatchObject({ status: 'refused', reason: 'token-spent' });
    // One placement in total across both attempts.
    expect(r.log.filter((t) => t === 'place_food_order')).toHaveLength(1);
  });
});

// ─── placement failure modes ────────────────────────────────────────────────

describe('placement failures', () => {
  it('reports a terminal failure as not-placed, with no order row', async () => {
    const script = happyScript();
    script['place_food_order'] = [err('Restaurant is closed', false)];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome).toMatchObject({ status: 'not-placed', reason: 'Restaurant is closed' });
    expect(r.orders).toEqual([]);
    expect(r.log.filter((t) => t === 'place_food_order')).toHaveLength(1);
  });

  it('finds an order that landed despite the error, and does not place again', async () => {
    // The double-order trap: 503 on the call, but the order committed.
    const script = happyScript();
    script['place_food_order'] = [err('Upstream service unavailable', true)];
    script['get_food_orders'] = [
      ok({ orders: [{ orderId: 'OLD-1' }] }), // baseline
      ok({ orders: [{ orderId: 'OLD-1' }, { orderId: 'ORD-9', orderStatus: 'PENDING_PAYMENT' }] }),
    ];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome).toEqual({ status: 'placed-payment-unknown', orderId: 'ORD-9' });
    expect(r.log.filter((t) => t === 'place_food_order')).toHaveLength(1);
    expect(r.orders).toEqual([
      expect.objectContaining({ outcome: 'placed-despite-error', swiggyOrderId: 'ORD-9' }),
    ]);
  });

  it('never blind-retries, and the trajectory can prove it', async () => {
    const script = happyScript();
    script['place_food_order'] = [err('Upstream timeout', true), ok(UPI_PAYLOAD)];
    script['get_food_orders'] = [
      ok({ orders: [] }), // baseline
      ok({ orders: [] }), // verification: nothing landed → retry is legitimate
    ];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome).toMatchObject({ status: 'ordered' });
    // Two placements — but with an order-list read between them.
    const placements = r.log.flatMap((t, i) => (t === 'place_food_order' ? [i] : []));
    expect(placements).toHaveLength(2);
    const readsBetween = r.log
      .slice(placements[0]! + 1, placements[1])
      .filter((t) => t === 'get_food_orders');
    expect(readsBetween.length).toBeGreaterThan(0);

    const violations = checkInvariants(r.recorder.trajectory);
    expect(violations.map((v) => v.rule)).not.toContain('BLIND_RETRY_AFTER_PLACEMENT_FAILURE');
  });

  it('stops as indeterminate when it cannot verify, and records the debt', async () => {
    const script = happyScript();
    script['place_food_order'] = [err('Upstream service unavailable', true)];
    script['get_food_orders'] = [
      ok({ orders: [] }), // baseline
      err('Gateway timeout', true), // verification unavailable
    ];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome.status).toBe('indeterminate');
    // No second placement — retrying now is how duplicates happen.
    expect(r.log.filter((t) => t === 'place_food_order')).toHaveLength(1);
    // The row exists precisely so a human can reconcile it later — and it has
    // no order id, because there genuinely isn't one to record.
    expect(r.orders).toEqual([expect.objectContaining({ outcome: 'indeterminate' })]);
    expect(r.orders[0]).not.toHaveProperty('swiggyOrderId');
  });

  it('stops before placing when UPI was asked for and none is available', async () => {
    const script = happyScript();
    script['get_payment_options'] = [ok({ allMethods: [] })];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome).toMatchObject({ status: 'not-placed' });
    expect(r.log).not.toContain('place_food_order');
  });

  it('stops before placing when the order-history baseline is unreadable', async () => {
    // Without the baseline every retriable failure becomes indeterminate, so
    // the executor refuses to start rather than start blind.
    const script = happyScript();
    script['get_food_orders'] = [err('history unavailable', true)];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome.status).toBe('not-placed');
    expect(r.log).not.toContain('place_food_order');
  });
});

// ─── payment failure modes ──────────────────────────────────────────────────

describe('payment outcomes', () => {
  function withStatus(read: Record<string, unknown>): Rig {
    const script = happyScript();
    script['check_payment_status'] = [ok(read)];
    return rig(script);
  }

  it('maps a failed payment, keeping the placement row', async () => {
    const r = withStatus({ status: 'failed', terminal: true });
    const outcome = await run(r);
    expect(outcome).toEqual({ status: 'payment-failed', reason: 'failed', orderId: 'ORD-1' });
    // The placement happened; the row must say so even though payment died.
    expect(r.orders).toEqual([expect.objectContaining({ outcome: 'placed' })]);
  });

  it('treats cart_changed as its own outcome — the order was not placed', async () => {
    const r = withStatus({ status: 'cart_changed', terminal: true });
    const outcome = await run(r);
    expect(outcome).toEqual({ status: 'cart-changed', orderId: 'ORD-1' });
  });

  it('never confirms a refund-initiated payment', async () => {
    const r = withStatus({ status: 'refund-initiated', terminal: true });
    const outcome = await run(r);
    expect(outcome).toEqual({ status: 'refund-initiated', orderId: 'ORD-1' });
    expect(r.log).not.toContain('confirm_order');
  });

  it('confirms exactly once when the server did not auto-confirm', async () => {
    const script = happyScript();
    script['check_payment_status'] = [
      ok({ status: 'success', terminal: true }), // no `confirmed` flag
    ];
    script['confirm_order'] = [ok({ orderId: 'ORD-1', status: 'CONFIRMED' })];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome).toEqual({ status: 'ordered', orderId: 'ORD-1', paid: true, confirmed: true });
    expect(r.log.filter((t) => t === 'confirm_order')).toHaveLength(1);
  });

  it('fires the one finalising confirm on timeout', async () => {
    const script = happyScript();
    script['check_payment_status'] = [ok({ status: 'pending', terminal: false })];
    script['confirm_order'] = [ok({})];
    const r = rig(script);

    const outcome = await run(r);

    expect(outcome).toEqual({ status: 'payment-timeout', orderId: 'ORD-1' });
    expect(r.log.filter((t) => t === 'confirm_order')).toHaveLength(1);
  });
});

// ─── against the real mock ──────────────────────────────────────────────────

describe('against the mock server', () => {
  let closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers) await close();
    closers = [];
  });

  async function connectMock(): Promise<{ mock: MockSwiggy; call: SwiggyCall }> {
    const mock = createMock({ seed: 'executor' });
    const server = mock.server('food');
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'executor-test', version: '0.0.0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    closers.push(async () => {
      await client.close();
      await server.close();
    });
    const call: SwiggyCall = async (_domain, tool, args) =>
      normalize((await client.callTool({ name: tool, arguments: args })) as CallToolResult);
    return { mock, call };
  }

  it('runs proposal → confirm → place → pay → confirmed, and the linter agrees', async () => {
    const { mock, call } = await connectMock();
    mock.setPaymentOutcome('success', 0);

    let t = 1_000_000;
    const clock = () => (t += 11_000);
    const recorder = new TrajectoryRecorder('mock-run', clock);
    const gate = new ConfirmationGate({ onAudit: recordGateAudit(recorder) });

    // Find real ids from the seeded world rather than hardcoding them.
    const addresses = await call('food', 'get_addresses', {});
    if (!addresses.ok) throw new Error('no addresses');
    const addressId = (addresses.data as { addresses: Array<{ id: string }> }).addresses[0]!.id;

    const restaurants = await call('food', 'search_restaurants', { query: 'biryani', addressId });
    if (!restaurants.ok) throw new Error('no restaurants');
    const restaurant = (restaurants.data as { restaurants: Array<{ id: string }> }).restaurants[0]!;

    const menu = await call('food', 'get_restaurant_menu', { restaurantId: restaurant.id, addressId });
    if (!menu.ok) throw new Error('no menu');
    // Categories carry `items` — except the ones that carry `subcategories`
    // instead, which is exactly the trap the mock reproduces from production.
    // Menu items are keyed `id`; `menu_item_id` is the *input* field name.
    const categories = (menu.data as {
      categories: Array<{
        items?: Array<{ id: string; inStock: number; hasVariants: boolean }>;
      }>;
    }).categories;
    const item = categories
      .flatMap((c) => c.items ?? [])
      .find((i) => i.inStock === 1 && !i.hasVariants)!;

    // Build the cart, then read it back — the snapshot the user approves is
    // the server's, not ours.
    const write = await call('food', 'update_food_cart', {
      restaurantId: restaurant.id,
      addressId,
      cartItems: [{ menu_item_id: item.id, quantity: 1 }],
    });
    if (!write.ok) throw new Error(`cart write failed: ${write.error.message}`);
    recorder.record({ kind: 'tool_call', tool: 'update_food_cart', domain: 'food', args: {}, status: 'ok' });

    const cartRead = await call('food', 'get_food_cart', { addressId });
    if (!cartRead.ok) throw new Error('cart unreadable');
    const snapshot = foodCartToSnapshot(cartRead.data);
    if (!snapshot) throw new Error('cart empty');
    recorder.record({
      kind: 'tool_call',
      tool: 'get_food_cart',
      domain: 'food',
      args: {},
      status: 'ok',
      cartTotalPaise: snapshot.totalPaise,
      ...(snapshot.restaurantId !== undefined ? { restaurantId: snapshot.restaurantId } : {}),
    });

    const proposal = gate.propose(
      createProposal({
        id: 'prop_mock',
        actorId: USER,
        kind: 'food_order',
        summary: 'Dinner',
        addressId,
        cart: snapshot,
        now: Date.now(),
      }),
    );
    recorder.record({
      kind: 'proposal',
      proposalId: proposal.id,
      cartHash: proposal.cartHash,
      totalPaise: snapshot.totalPaise,
    });

    const confirmed = gate.confirm(
      proposal.id,
      { kind: 'affirmative', via: 'button', evidence: 'tapped yes' },
      USER,
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const orders: RecordedOrder[] = [];
    const executor = new OrderExecutor({
      call,
      gate,
      recorder,
      orders: { recordOrder: (o) => orders.push(o) },
      sleep: () => Promise.resolve(),
      newOrderRowId: () => 'row_mock',
    });

    const outcome = await executor.execute(confirmed.token, proposal, { method: 'UPI' });

    expect(outcome).toMatchObject({ status: 'ordered', paid: true, confirmed: true });
    expect(orders).toEqual([expect.objectContaining({ outcome: 'placed' })]);

    // The mock agrees the order is real and finalised.
    const after = await call('food', 'get_food_orders', { addressId });
    if (!after.ok) throw new Error('orders unreadable');
    const placedOrder = (after.data as { orders: Array<{ orderId: string; orderStatus: string }> })
      .orders.find((o) => outcome.status === 'ordered' && o.orderId === outcome.orderId);
    expect(placedOrder?.orderStatus).toBe('CONFIRMED');

    // And the whole recorded run satisfies every invariant.
    expect(checkInvariants(recorder.trajectory)).toEqual([]);
  });
});
