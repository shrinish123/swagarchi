import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import type { MockSwiggy } from '@bawarchi/swiggy-mcp-mock';
import { extractOrderRefs, normalize, placeOrderSafely } from '@bawarchi/swiggy-kit';
import type { SwiggyResult } from '@bawarchi/swiggy-kit';
import { readButton, CONFIRM_BUTTON_ID } from '../src/assent.js';
import { foodCartToSnapshot, describeCart } from '../src/cart.js';
import { ConfirmationGate } from '../src/gate.js';
import { createProposal } from '../src/proposal.js';
import type { CartSnapshot } from '../src/proposal.js';

/**
 * The gate wired into a real ordering path.
 *
 * The unit tests prove the gate's logic in isolation. These prove it is
 * actually load-bearing: an order reaches the server only by passing through
 * it, and when the cart drifts, nothing is placed at all.
 */

const HOME = 'addr_01HXYZHOME';
const USER = '+919000000000';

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

async function connect(): Promise<Session> {
  const mock = createMock({ seed: 'core' });
  const server = mock.server('food');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'core-test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    mock,
    call: async (tool, args = {}) =>
      normalize((await client.callTool({ name: tool, arguments: args })) as CallToolResult),
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function addBiryani(s: Session, quantity = 1): Promise<void> {
  await s.call('update_food_cart', {
    restaurantId: 'rest_42',
    addressId: HOME,
    cartItems: [{ menu_item_id: 'item_101', quantity }],
  });
}

async function readSnapshot(s: Session): Promise<CartSnapshot | undefined> {
  const cart = await s.call('get_food_cart', { addressId: HOME });
  return cart.ok ? foodCartToSnapshot(cart.data) : undefined;
}

async function orderCount(s: Session): Promise<number> {
  const orders = await s.call('get_food_orders', { addressId: HOME });
  return orders.ok ? extractOrderRefs(orders.data).length : -1;
}

describe('an order reaches Swiggy only through the gate', () => {
  it('places exactly one order after a human taps yes', async () => {
    session = await connect();
    await addBiryani(session);

    const snapshot = await readSnapshot(session);
    expect(snapshot).toBeDefined();

    const gate = new ConfirmationGate();
    const proposal = gate.propose(
      createProposal({
        addressId: 'addr_home',
        id: 'p1',
        actorId: USER,
        kind: 'food_order',
        summary: describeCart(snapshot!),
        cart: snapshot!,
        now: Date.now(),
      }),
    );

    // What the user sees is what gets hashed.
    expect(proposal.summary).toContain('Chicken Biryani');

    const confirmed = gate.confirm(proposal.id, readButton(CONFIRM_BUTTON_ID), USER);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const result = await gate.execute(
      confirmed.token,
      () => readSnapshot(session!),
      () =>
        placeOrderSafely({
          place: () =>
            session!.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' }),
          checkPlaced: async () => {
            const orders = await session!.call('get_food_orders', { addressId: HOME });
            return orders.ok ? extractOrderRefs(orders.data) : [];
          },
          sleep: () => Promise.resolve(),
        }),
    );

    expect(result.status).toBe('executed');
    if (result.status === 'executed') expect(result.value.status).toBe('placed');
    expect(await orderCount(session)).toBe(1);
  });

  it('places NOTHING when the cart changed between yes and execute', async () => {
    session = await connect();
    await addBiryani(session, 1);

    const snapshot = await readSnapshot(session);
    const gate = new ConfirmationGate();
    gate.propose(
      createProposal({
        addressId: 'addr_home',
        id: 'p1',
        actorId: USER,
        kind: 'food_order',
        summary: describeCart(snapshot!),
        cart: snapshot!,
        now: Date.now(),
      }),
    );
    const confirmed = gate.confirm('p1', readButton(CONFIRM_BUTTON_ID), USER);
    if (!confirmed.ok) throw new Error('expected a token');

    // The user edits in the Swiggy app after saying yes — the exact scenario
    // Swiggy's own docs warn about, and the reason cart state is never cached.
    await addBiryani(session, 3);

    const perform = vi.fn();
    const result = await gate.execute(confirmed.token, () => readSnapshot(session!), perform);

    expect(result.status).toBe('stale');
    expect(perform).not.toHaveBeenCalled();
    // The assertion that matters: no order exists.
    expect(await orderCount(session)).toBe(0);
  });

  it('places nothing when the cart expired under the confirmation', async () => {
    session = await connect();
    await addBiryani(session);
    const snapshot = await readSnapshot(session);

    const gate = new ConfirmationGate();
    gate.propose(
      createProposal({
        addressId: 'addr_home',
        id: 'p1',
        actorId: USER,
        kind: 'food_order',
        summary: 's',
        cart: snapshot!,
        now: Date.now(),
      }),
    );
    const confirmed = gate.confirm('p1', readButton(CONFIRM_BUTTON_ID), USER);
    if (!confirmed.ok) throw new Error('expected a token');

    // CART_EXPIRED makes get_food_cart fail, so the gate cannot verify.
    session.mock.scenario('cart-expired');

    const perform = vi.fn();
    const result = await gate.execute(confirmed.token, () => readSnapshot(session!), perform);

    expect(result.status).toBe('refused');
    if (result.status === 'refused') expect(result.reason).toBe('cart-unavailable');
    expect(perform).not.toHaveBeenCalled();
    expect(await orderCount(session)).toBe(0);
  });

  it('still places exactly one order when placement 5xxs after committing', async () => {
    // The gate and the idempotency guard have to compose: one human yes, one
    // order, even when the server lies about whether it worked.
    session = await connect();
    await addBiryani(session);
    const snapshot = await readSnapshot(session);

    const gate = new ConfirmationGate();
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p1', actorId: USER, kind: 'food_order', summary: 's', cart: snapshot!, now: Date.now() }),
    );
    const confirmed = gate.confirm('p1', readButton(CONFIRM_BUTTON_ID), USER);
    if (!confirmed.ok) throw new Error('expected a token');

    session.mock.scenario('place-order-5xx-but-placed');

    const result = await gate.execute(
      confirmed.token,
      () => readSnapshot(session!),
      () =>
        placeOrderSafely({
          place: () =>
            session!.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' }),
          checkPlaced: async () => {
            const orders = await session!.call('get_food_orders', { addressId: HOME });
            return orders.ok ? extractOrderRefs(orders.data) : [];
          },
          sleep: () => Promise.resolve(),
        }),
    );

    expect(result.status).toBe('executed');
    if (result.status === 'executed') {
      expect(result.value.status).toBe('placed-despite-error');
    }
    expect(await orderCount(session)).toBe(1);
  });

  it('refuses a second execution even if the agent tries again', async () => {
    session = await connect();
    await addBiryani(session);
    const snapshot = await readSnapshot(session);

    const gate = new ConfirmationGate();
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p1', actorId: USER, kind: 'food_order', summary: 's', cart: snapshot!, now: Date.now() }),
    );
    const confirmed = gate.confirm('p1', readButton(CONFIRM_BUTTON_ID), USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const place = (): Promise<SwiggyResult<unknown>> =>
      session!.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });

    await gate.execute(confirmed.token, () => readSnapshot(session!), place);
    // An agent re-running its plan reaches for the same token. It is spent.
    const second = await gate.execute(confirmed.token, () => readSnapshot(session!), place);

    expect(second.status).toBe('refused');
    expect(await orderCount(session)).toBe(1);
  });
});

describe('cart snapshots from real Swiggy shapes', () => {
  it('reads a populated Food cart', async () => {
    session = await connect();
    await addBiryani(session, 2);
    const snapshot = await readSnapshot(session);

    expect(snapshot?.restaurantId).toBe('rest_42');
    expect(snapshot?.lines).toHaveLength(1);
    expect(snapshot?.lines[0]?.quantity).toBe(2);
    // Money is paise, so nothing downstream compares floats.
    expect(Number.isInteger(snapshot?.totalPaise)).toBe(true);
    expect(snapshot!.totalPaise).toBeGreaterThan(0);
  });

  it('returns undefined for an empty cart rather than an empty snapshot', async () => {
    // An empty Food cart is Swiggy's raw upstream leak — statusCode, tid, sid,
    // data: null. There is nothing to confirm, and "no cart" must not hash to
    // the same thing as "a cart that happens to cost nothing".
    session = await connect();
    expect(await readSnapshot(session)).toBeUndefined();
  });

  it('captures variants as part of the identity', async () => {
    session = await connect();
    await session.call('update_food_cart', {
      restaurantId: 'rest_42',
      addressId: HOME,
      cartItems: [
        {
          menu_item_id: 'item_101',
          quantity: 1,
          variants: [{ variation_id: 'var_family' }],
          addons: [{ choice_id: 'ac_raita' }],
        },
      ],
    });
    const snapshot = await readSnapshot(session);
    expect(snapshot?.lines[0]?.options).toContain('var_family');
    expect(snapshot?.lines[0]?.options).toContain('ac_raita');
  });
});
