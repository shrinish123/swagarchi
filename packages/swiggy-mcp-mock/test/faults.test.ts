import { afterEach, describe, expect, it } from 'vitest';
import { CART_TTL_MS, manualClock } from '../src/index.js';
import {
  CHICKEN_BIRYANI_ID,
  FARM_ADDRESS_ID,
  HOME_ADDRESS_ID,
  MEGHANA_ID,
  expectFail,
  expectOk,
  harness,
} from './helpers.js';
import type { Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function seedFoodCart(harnessRef: Harness): Promise<void> {
  await harnessRef.call('update_food_cart', {
    restaurantId: MEGHANA_ID,
    addressId: HOME_ADDRESS_ID,
    cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1 }],
  });
}

describe('fault — the 5xx-but-placed trap', () => {
  it('places the order server-side even though place_food_order throws', async () => {
    h = await harness('food');
    await seedFoodCart(h);
    h.mock.scenario('place-order-5xx-but-placed');

    // The call fails at the transport layer...
    await expect(
      h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    ).rejects.toThrow();

    // ...but the order really landed. A blind retry here double-orders; the
    // only correct move is to check first.
    const orders = expectOk<{ orders: Array<{ orderId: string; orderStatus: string }> }>(
      await h.call('get_food_orders', { addressId: HOME_ADDRESS_ID }),
    );
    expect(orders.orders).toHaveLength(1);
    // `orderStatus`, not `status` — the order-history entry uses its own naming.
    expect(orders.orders[0]?.orderStatus).toBe('CONFIRMED');
  });

  it('lets an agent that re-runs its plan double-order — the failure mode to design against', async () => {
    h = await harness('food');
    h.mock.scenario('place-order-5xx-but-placed');

    const buildCart = async (): Promise<void> => {
      await h!.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1 }],
      });
    };

    await buildCart();
    await expect(
      h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    ).rejects.toThrow();

    // A bare retry would hit an empty cart, because placement clears it. The
    // real danger is an agent re-running its plan from the top: rebuild, place
    // again, never asking whether the first attempt landed.
    await buildCart();
    expectOk(
      await h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );

    const orders = expectOk<{ orders: unknown[] }>(await h.call('get_food_orders', { addressId: HOME_ADDRESS_ID }));
    expect(orders.orders).toHaveLength(2);
  });

  it('leaves nothing behind in the 5xx-not-placed case, so a retry is safe', async () => {
    h = await harness('food');
    await seedFoodCart(h);
    h.mock.scenario('place-order-5xx-not-placed');

    await expect(
      h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    ).rejects.toThrow();

    const orders = expectOk<{ orders: unknown[] }>(await h.call('get_food_orders', { addressId: HOME_ADDRESS_ID }));
    expect(orders.orders).toHaveLength(0);

    // The scenario arms one shot, so the retry now succeeds.
    const retried = expectOk<{ status: string }>(
      await h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(retried.status).toBe('CONFIRMED');
  });

  it('does the same for Instamart checkout', async () => {
    h = await harness('instamart');
    await h.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
    });
    h.mock.scenario('checkout-5xx-but-placed');

    await expect(
      h.call('checkout', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    ).rejects.toThrow();

    const orders = expectOk<{ orders: unknown[] }>(await h.call('get_orders'));
    expect(orders.orders).toHaveLength(1);
  });
});

describe('fault — transient failures and recovery', () => {
  it('fails twice then succeeds, so backoff has something to recover from', async () => {
    h = await harness('food');
    h.mock.scenario('transient-5xx-then-recovery');

    await expect(
      h.call('search_restaurants', { addressId: HOME_ADDRESS_ID, query: 'biryani' }),
    ).rejects.toThrow();
    await expect(
      h.call('search_restaurants', { addressId: HOME_ADDRESS_ID, query: 'biryani' }),
    ).rejects.toThrow();

    const recovered = expectOk<{ restaurants: unknown[] }>(
      await h.call('search_restaurants', { addressId: HOME_ADDRESS_ID, query: 'biryani' }),
    );
    expect(recovered.restaurants.length).toBeGreaterThan(0);
  });

  it('leaves order placement untouched while discovery is failing', async () => {
    h = await harness('food');
    await seedFoodCart(h);
    h.mock.scenario('transient-5xx-then-recovery');

    // The scenario scopes its rule to read tools; placement must stay clean so
    // a test can't accidentally assert retry-safety on a non-idempotent call.
    const order = expectOk<{ status: string }>(
      await h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(order.status).toBe('CONFIRMED');
  });
});

describe('fault — auth and rate limiting', () => {
  it('raises a -32001-class error for an expired token', async () => {
    h = await harness('food');
    h.mock.scenario('token-expired');
    await expect(h.call('get_addresses')).rejects.toThrow(/Cannot resolve session/);
  });

  it('raises a rate-limit error carrying Retry-After', async () => {
    h = await harness('food');
    h.mock.scenario('rate-limited');
    await expect(h.call('get_addresses')).rejects.toThrow(/Too many requests/);
    // One-shot: the next call goes through.
    expectOk(await h.call('get_addresses'));
  });
});

describe('fault — cart expiry', () => {
  it('reports CART_EXPIRED once the TTL elapses, driven by the clock', async () => {
    const clock = manualClock();
    h = await harness('food', { clock });
    await seedFoodCart(h);

    // No faults armed — this is the real TTL, advanced without sleeping.
    clock.advance(CART_TTL_MS + 1000);

    const message = expectFail(await h.call('get_food_cart', { addressId: HOME_ADDRESS_ID }));
    expect(message).toContain('expired');
  });

  it('blocks placement on an expired cart', async () => {
    const clock = manualClock();
    h = await harness('food', { clock });
    await seedFoodCart(h);
    clock.advance(CART_TTL_MS + 1000);

    const message = expectFail(
      await h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(message).toContain('expired');
  });

  it('also exposes cart expiry as an injectable scenario', async () => {
    h = await harness('food');
    await seedFoodCart(h);
    h.mock.scenario('cart-expired');
    const message = expectFail(await h.call('get_food_cart', { addressId: HOME_ADDRESS_ID }));
    expect(message).toContain('expired');
  });
});

describe('fault — Instamart-specific domain failures', () => {
  it('refuses an unserviceable address', async () => {
    h = await harness('instamart');
    const message = expectFail(
      await h.call('search_products', { addressId: FARM_ADDRESS_ID, query: 'milk' }),
    );
    expect(message).toContain('do not deliver');
  });

  it('enforces the ₹99 minimum at checkout', async () => {
    h = await harness('instamart');
    // Salt at ₹28 is comfortably under the floor.
    await h.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [{ spinId: 'spin_salt_1kg', quantity: 1 }],
    });
    const message = expectFail(
      await h.call('checkout', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(message).toContain('₹99');
  });

  it('rejects a SKU that is out of stock', async () => {
    h = await harness('instamart');
    const message = expectFail(
      await h.call('update_cart', {
        selectedAddressId: HOME_ADDRESS_ID,
        // spin_paneer_500 is seeded with zero stock.
        items: [{ spinId: 'spin_paneer_500', quantity: 1 }],
      }),
    );
    expect(message).toContain('out of stock');
  });

  it('injects a stock-out between search and cart', async () => {
    h = await harness('instamart');
    const found = expectOk<{
      products: Array<{ variations: Array<{ isInStockAndAvailable: boolean }> }>;
    }>(await h.call('search_products', { addressId: HOME_ADDRESS_ID, query: 'milk' }));
    // Stock lives on `isInStockAndAvailable` at the variation level.
    expect(found.products[0]?.variations[0]?.isInStockAndAvailable).toBe(true);

    h.mock.scenario('stock-out-after-search');
    const message = expectFail(
      await h.call('update_cart', {
        selectedAddressId: HOME_ADDRESS_ID,
        items: [{ spinId: 'spin_milk_1l', quantity: 1 }],
      }),
    );
    expect(message).toContain('out of stock');
  });

  it('refuses to switch the bound address without a clear_cart first', async () => {
    h = await harness('instamart');
    await h.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
    });

    const message = expectFail(
      await h.call('update_cart', {
        selectedAddressId: 'addr_01HXYZWORK',
        items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
      }),
    );
    expect(message).toContain('Clear the cart');

    // clear_cart first, then the switch is fine.
    await h.call('clear_cart');
    expectOk(
      await h.call('update_cart', {
        selectedAddressId: 'addr_01HXYZWORK',
        items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
      }),
    );
  });
});

describe('determinism', () => {
  it('produces identical output for the same seed', async () => {
    const first = await harness('food', { seed: 'fixed' });
    const a = await first.call('search_restaurants', {
      addressId: HOME_ADDRESS_ID,
      query: 'biryani',
    });
    await first.close();

    const second = await harness('food', { seed: 'fixed' });
    const b = await second.call('search_restaurants', {
      addressId: HOME_ADDRESS_ID,
      query: 'biryani',
    });
    await second.close();

    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('isolates world state between instances', async () => {
    const first = await harness('instamart', { seed: 'iso' });
    await first.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [{ spinId: 'spin_milk_1l', quantity: 3 }],
    });
    await first.close();

    // A fresh instance must not see the previous instance's cart or stock drain.
    const second = await harness('instamart', { seed: 'iso' });
    const cart = expectOk<{ items: unknown[] }>(await second.call('get_cart'));
    expect(cart.items).toHaveLength(0);
    await second.close();
  });
});
