import { afterEach, describe, expect, it } from 'vitest';
import {
  CHICKEN_BIRYANI_ID,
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

describe('Food — the canonical journey', () => {
  it('exposes every documented tool on the Food server', async () => {
    h = await harness('food');
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name).sort();

    // 17 advertised on the index page + get_food_delivery_status, which has a
    // reference page but is omitted from the index because it is widget-only.
    expect(names).toEqual([
      'apply_food_coupon',
      'check_payment_status',
      'confirm_order',
      'fetch_food_coupons',
      'flush_food_cart',
      'get_addresses',
      'get_food_cart',
      'get_food_delivery_status',
      'get_food_order_details',
      'get_food_orders',
      'get_payment_options',
      'get_restaurant_menu',
      'place_food_order',
      'report_error',
      'search_menu',
      'search_restaurants',
      'track_food_order',
      'update_food_cart',
    ]);
  });

  it('runs address → search → menu → cart → place → track on the Cash path', async () => {
    h = await harness('food');

    const addresses = expectOk<{ addresses: Array<{ id: string; addressTag: string }> }>(
      await h.call('get_addresses'),
    );
    expect(addresses.addresses[0]?.addressTag).toBe('Home');

    const search = expectOk<{ restaurants: Array<{ id: string; availabilityStatus: string }> }>(
      await h.call('search_restaurants', { addressId: HOME_ADDRESS_ID, query: 'biryani' }),
    );
    expect(search.restaurants.some((r) => r.id === MEGHANA_ID)).toBe(true);

    expectOk(
      await h.call('get_restaurant_menu', {
        addressId: HOME_ADDRESS_ID,
        restaurantId: MEGHANA_ID,
      }),
    );

    const cart = expectOk<{ total: number; items: unknown[] }>(
      await h.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1 }],
      }),
    );
    expect(cart.items).toHaveLength(1);

    const order = expectOk<{ orderId: string; status: string }>(
      await h.call('place_food_order', {
        addressId: HOME_ADDRESS_ID,
        paymentMethod: 'Cash',
      }),
    );
    expect(order.status).toBe('CONFIRMED');

    const tracked = expectOk<{ status: string }>(
      await h.call('track_food_order', { orderId: order.orderId }),
    );
    expect(tracked.status).toBe('CONFIRMED');
  });

  it('accepts "COD" as well as "Cash" — the docs use both for the same path', async () => {
    h = await harness('food');
    await seedCart(h);

    // The order-food recipe passes paymentMethod:"COD"; the place_food_order
    // reference documents "Cash". A caller following either must not be broken.
    const order = expectOk<{ status: string }>(
      await h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'COD' }),
    );
    expect(order.status).toBe('CONFIRMED');
  });

  it('empties the cart when the restaurant changes, without warning the caller', async () => {
    h = await harness('food');
    await seedCart(h);

    // Switching restaurants flushes server-side. Surfacing that to the user is
    // the client's job — the server just does it.
    const switched = expectOk<{ items: unknown[]; restaurantId: string }>(
      await h.call('update_food_cart', {
        restaurantId: 'rest_23',
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: 'item_301', quantity: 1 }],
      }),
    );
    expect(switched.restaurantId).toBe('rest_23');
    expect(switched.items).toHaveLength(1);
  });

  it('refuses to place an order at or above the ₹1000 cap', async () => {
    h = await harness('food');
    // 3 x Butter Chicken at ₹545 clears the cap comfortably.
    await h.call('update_food_cart', {
      restaurantId: 'rest_23',
      addressId: HOME_ADDRESS_ID,
      cartItems: [{ menu_item_id: 'item_301', quantity: 3 }],
    });

    const message = expectFail(
      await h.call('place_food_order', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(message).toContain('₹1000');
  });

  it('rejects a closed restaurant at cart time', async () => {
    h = await harness('food');
    const message = expectFail(
      await h.call('update_food_cart', {
        // rest_58 is seeded CLOSED.
        restaurantId: 'rest_58',
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: 'item_601', quantity: 1 }],
      }),
    );
    expect(message).toContain('closed');
  });

  it('rejects an out-of-stock item', async () => {
    h = await harness('food');
    const message = expectFail(
      await h.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        // item_106 (Apollo Fish) is seeded out of stock.
        cartItems: [{ menu_item_id: 'item_106', quantity: 1 }],
      }),
    );
    expect(message).toContain('unavailable');
  });
});

describe('Food — variant and addon formats', () => {
  it('omits variant data from search_menu, as production does', async () => {
    h = await harness('food');
    const result = expectOk<{ items: Array<Record<string, unknown>> }>(
      await h.call('search_menu', { addressId: HOME_ADDRESS_ID, query: 'chicken' }),
    );

    expect(result.items.length).toBeGreaterThan(0);
    for (const item of result.items) {
      // Measured against live: the list carries no variants at all. A client
      // that expects to pick a variant straight from search results is wrong.
      expect('variations' in item).toBe(false);
      expect('variantsV2' in item).toBe(false);
      // And the snake_case keys sit right beside camelCase ones.
      expect(item['menu_item_id']).toBeDefined();
      expect(item['restaurant_id']).toBeDefined();
      // `inStock` is a number; `rating`, when present, is a string — production
      // omits it on unrated items rather than sending null.
      expect(typeof item['inStock']).toBe('number');
      if (item['rating'] !== undefined) expect(typeof item['rating']).toBe('string');
    }
  });

  it('reports valid_addons scoped to the variant actually selected', async () => {
    h = await harness('food');

    // Single portion: the family-only gravy must NOT be offered.
    const single = expectOk<{ items: Array<{ valid_addons: string[] }> }>(
      await h.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1, variants: [{ variation_id: 'var_single' }] }],
      }),
    );
    expect(single.items[0]?.valid_addons).not.toContain('ac_extra_gravy');
    expect(single.items[0]?.valid_addons).toContain('ac_raita');

    await h.call('flush_food_cart');

    // Family pack: now it is.
    const family = expectOk<{ items: Array<{ valid_addons: string[] }> }>(
      await h.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1, variants: [{ variation_id: 'var_family' }] }],
      }),
    );
    expect(family.items[0]?.valid_addons).toContain('ac_extra_gravy');
  });

  it('rejects an addon that the chosen variant does not permit', async () => {
    h = await harness('food');
    const message = expectFail(
      await h.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        cartItems: [
          {
            menu_item_id: CHICKEN_BIRYANI_ID,
            quantity: 1,
            variants: [{ variation_id: 'var_single' }],
            addons: [{ choice_id: 'ac_extra_gravy' }],
          },
        ],
      }),
    );
    expect(message).toContain('not available for the selected variant');
  });

  it('prices variants and addons into the line total', async () => {
    h = await harness('food');
    const cart = expectOk<{ items: Array<{ total: number }> }>(
      await h.call('update_food_cart', {
        restaurantId: MEGHANA_ID,
        addressId: HOME_ADDRESS_ID,
        cartItems: [
          {
            menu_item_id: CHICKEN_BIRYANI_ID,
            quantity: 2,
            variants: [{ variation_id: 'var_family' }],
            addons: [{ choice_id: 'ac_raita' }],
          },
        ],
      }),
    );
    // (349 base + 320 family + 40 raita) x 2
    expect(cart.items[0]?.total).toBe((349 + 320 + 40) * 2);
  });
});

describe('Food — coupons', () => {
  it('does not treat an auto-suggested coupon as applied', async () => {
    h = await harness('food');
    await seedCart(h);

    const cart = expectOk<{ offers: { coupon_applied: string; coupon_discount: number } }>(
      await h.call('get_food_cart', { addressId: HOME_ADDRESS_ID }),
    );
    // coupon_applied is populated while coupon_discount is 0 — "best available",
    // NOT applied. A client reading presence alone reports fake savings.
    expect(cart.offers.coupon_applied).toBeTruthy();
    expect(cart.offers.coupon_discount).toBe(0);
  });

  it('applies a Cash-compatible coupon and reflects it in the bill', async () => {
    h = await harness('food');
    await seedCart(h);

    const applied = expectOk<{ discount: number; offers: { coupon_discount: number } }>(
      await h.call('apply_food_coupon', { couponCode: 'TRYNEW', addressId: HOME_ADDRESS_ID }),
    );
    expect(applied.discount).toBeGreaterThan(0);
    expect(applied.offers.coupon_discount).toBe(applied.discount);
  });

  it('rejects an online-payment-only coupon on the Cash path', async () => {
    h = await harness('food');
    await seedCart(h);
    const message = expectFail(await h.call('apply_food_coupon', { couponCode: 'UPIFIRST', addressId: HOME_ADDRESS_ID }));
    expect(message).toContain('online payment');
  });

  it('flags which coupons require online payment before the caller commits', async () => {
    h = await harness('food');
    await seedCart(h);
    const result = expectOk<{
      coupon_sections: Array<{ coupons: Array<{ code: string; requiresOnlinePayment: boolean }> }>;
    }>(await h.call('fetch_food_coupons', { addressId: HOME_ADDRESS_ID, restaurantId: MEGHANA_ID }));
    // Coupons live one level down, inside a section — re-measured 2026-08-16.
    const coupons = result.coupon_sections.flatMap((section) => section.coupons);
    expect(coupons.find((c) => c.code === 'UPIFIRST')?.requiresOnlinePayment).toBe(true);
    expect(coupons.find((c) => c.code === 'TRYNEW')?.requiresOnlinePayment).toBe(false);
  });
});

export async function seedCart(h: Harness): Promise<void> {
  await h.call('update_food_cart', {
    restaurantId: MEGHANA_ID,
    addressId: HOME_ADDRESS_ID,
    cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1 }],
  });
}
