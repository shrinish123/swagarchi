import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import type { MockSwiggy } from '@bawarchi/swiggy-mcp-mock';
import { normalize, normalizeThrown } from '../src/normalize.js';

/**
 * The fixtures prove the normalizer handles real production output. This proves
 * it also handles the mock — which matters, because everything downstream
 * (`IdempotentOrderPlacer`, `PaymentFlow`, the whole agent) is tested against
 * the mock, and a normalizer that only worked on one of the two would make that
 * testing worthless.
 *
 * It is also a standing check that the mock has not drifted from production in
 * a way the read-only conformance run cannot see.
 */

const HOME = 'addr_01HXYZHOME';

interface Session {
  mock: MockSwiggy;
  call: (tool: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  close: () => Promise<void>;
}

let session: Session | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

async function connect(domain: 'food' | 'instamart', mock?: MockSwiggy): Promise<Session> {
  const instance = mock ?? createMock({ seed: 'kit' });
  const server = instance.server(domain);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'kit-test', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    mock: instance,
    call: async (tool, args = {}) =>
      (await client.callTool({ name: tool, arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('the same normalizer, against the mock', () => {
  it('reads the structured mode', async () => {
    session = await connect('food');
    const result = normalize<{ addresses: unknown[] }>(await session.call('get_addresses'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toBe('structuredContent');
    expect(Array.isArray(result.data.addresses)).toBe(true);
  });

  it('reads both halves of the Instamart asymmetry with one reader', async () => {
    // Re-measured 2026-08-16: these tools moved their SUCCESS path from the
    // JSON envelope to structuredContent while keeping the envelope on
    // FAILURE. The normalizer needed no change for that, which is the point of
    // it trying all three shapes rather than switching on the tool name.
    session = await connect('instamart');

    const success = normalize<{ products: unknown[] }>(
      await session.call('search_products', { addressId: HOME, query: 'milk' }),
    );
    expect(success.ok).toBe(true);
    if (!success.ok) return;
    expect(success.source).toBe('structuredContent');
    expect(Array.isArray(success.data.products)).toBe(true);

    // A bad address, not a missing one — a missing required argument is a
    // protocol-level rejection and never reaches the envelope renderer.
    const failure = normalize(
      await session.call('search_products', { addressId: 'addr_does_not_exist', query: 'milk' }),
    );
    expect(failure.ok).toBe(false);
    if (failure.ok) return;
    expect(failure.source).toBe('jsonEnvelope');
  });

  it('classifies the mock domain failures the kit will actually branch on', async () => {
    session = await connect('food');

    const badAddress = normalize(
      await session.call('search_restaurants', { addressId: 'nope', query: 'biryani' }),
    );
    expect(badAddress.ok).toBe(false);
    if (!badAddress.ok) expect(badAddress.error.code).toBe('ADDRESS_NOT_FOUND');

    const closed = normalize(
      await session.call('update_food_cart', {
        restaurantId: 'rest_58', // seeded CLOSED
        addressId: HOME,
        cartItems: [{ menu_item_id: 'item_601', quantity: 1 }],
      }),
    );
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error.code).toBe('RESTAURANT_CLOSED');
  });

  it('classifies the Instamart-specific failures', async () => {
    session = await connect('instamart');

    const unserviceable = normalize(
      await session.call('search_products', { addressId: 'addr_01HXYZFARM', query: 'milk' }),
    );
    if (unserviceable.ok) throw new Error('expected failure');
    expect(unserviceable.error.code).toBe('ADDRESS_NOT_SERVICEABLE');

    await session.call('update_cart', {
      selectedAddressId: HOME,
      items: [{ spinId: 'spin_salt_1kg', quantity: 1 }],
    });
    const belowMinimum = normalize(
      await session.call('checkout', { addressId: HOME, paymentMethod: 'Cash' }),
    );
    if (belowMinimum.ok) throw new Error('expected failure');
    expect(belowMinimum.error.code).toBe('MIN_ORDER_NOT_MET');
  });

  it('marks an injected 5xx retriable and an expired token not', async () => {
    session = await connect('food');

    session.mock.scenario('transient-5xx-then-recovery');
    try {
      await session.call('search_restaurants', { addressId: HOME, query: 'biryani' });
    } catch (err) {
      const result = normalizeThrown(err);
      if (result.ok) throw new Error('expected failure');
      expect(result.error.retriable).toBe(true);
    }

    session.mock.clearFaults().scenario('token-expired');
    const authFailure = normalize(await session.call('get_addresses'));
    if (authFailure.ok) throw new Error('expected failure');
    // Re-auth, never retry with the same token.
    expect(authFailure.error.code).toBe('UNAUTHENTICATED');
    expect(authFailure.error.retriable).toBe(false);
  });

  it('reads a cart-expiry failure as terminal, not retriable', async () => {
    session = await connect('food');
    await session.call('update_food_cart', {
      restaurantId: 'rest_42',
      addressId: HOME,
      cartItems: [{ menu_item_id: 'item_101', quantity: 1 }],
    });
    session.mock.scenario('cart-expired');

    const result = normalize(await session.call('get_food_cart', { addressId: HOME }));
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CART_EXPIRED');
    // Retrying will not un-expire it; the caller must rebuild.
    expect(result.error.retriable).toBe(false);
  });
});
