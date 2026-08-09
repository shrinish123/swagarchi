import { afterEach, describe, expect, it } from 'vitest';
import { HOME_ADDRESS_ID, expectFail, expectOk, harness } from './helpers.js';
import type { Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('Instamart — tool surface', () => {
  it('exposes every documented tool', async () => {
    h = await harness('instamart');
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name).sort();

    // Exactly the 14 the live server exposes. Five tools have reference pages
    // but are absent in production, so the mock must not offer them either.
    expect(names).toEqual([
      'check_payment_status',
      'checkout',
      'clear_cart',
      'confirm_order',
      'get_addresses',
      'get_cart',
      'get_delivery_status',
      'get_orders',
      'get_payment_options',
      'report_error',
      'search_products',
      'track_order',
      'update_cart',
      'your_go_to_items',
    ]);
  });
});

describe('Instamart — the canonical journey', () => {
  it('runs address → search → cart → checkout → track', async () => {
    h = await harness('instamart');

    const addresses = expectOk<{ addresses: Array<{ id: string }> }>(
      await h.call('get_addresses'),
    );
    expect(addresses.addresses.length).toBeGreaterThan(0);

    const found = expectOk<{
      products: Array<{ variations: Array<{ spinId: string; price: { offerPrice: number } }> }>;
    }>(await h.call('search_products', { addressId: HOME_ADDRESS_ID, query: 'milk' }));
    const spinId = found.products[0]?.variations[0]?.spinId;
    expect(spinId).toBeDefined();
    // Price is a nested object in production, not a flat number.
    expect(found.products[0]?.variations[0]?.price.offerPrice).toBeGreaterThan(0);

    expectOk(
      await h.call('update_cart', {
        selectedAddressId: HOME_ADDRESS_ID,
        items: [{ spinId, quantity: 4 }],
      }),
    );

    const cart = expectOk<{ items: unknown[]; cartAbsent: boolean; cartTotalAmount: string }>(
      await h.call('get_cart'),
    );
    expect(cart.items).toHaveLength(1);
    expect(cart.cartAbsent).toBe(false);
    // A string in production, not a number.
    expect(typeof cart.cartTotalAmount).toBe('string');

    const order = expectOk<{ orderId: string; status: string }>(
      await h.call('checkout', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(order.status).toBe('CONFIRMED');

    const tracked = expectOk<{ status: string; etaMins: number }>(
      await h.call('track_order', { orderId: order.orderId, lat: 12.9352, lng: 77.6245 }),
    );
    expect(tracked.status).toBe('CONFIRMED');
    expect(tracked.etaMins).toBeGreaterThan(0);
  });

  it('replaces the whole cart on update_cart, unlike Food which upserts', async () => {
    h = await harness('instamart');

    await h.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [
        { spinId: 'spin_milk_1l', quantity: 2 },
        { spinId: 'spin_eggs_12', quantity: 1 },
      ],
    });

    const replaced = expectOk<{ items: Array<{ spinId: string }> }>(
      await h.call('update_cart', {
        selectedAddressId: HOME_ADDRESS_ID,
        items: [{ spinId: 'spin_bread_400', quantity: 1 }],
      }),
    );
    // Replace, not merge — the milk and eggs are gone.
    expect(replaced.items).toHaveLength(1);
    expect(replaced.items[0]?.spinId).toBe('spin_bread_400');
  });

  it('serves your_go_to_items as a one-call reorder path', async () => {
    h = await harness('instamart');
    const goTo = expectOk<{ products: Array<{ name: string }> }>(
      await h.call('your_go_to_items', { addressId: HOME_ADDRESS_ID }),
    );
    expect(goTo.products.length).toBeGreaterThan(0);
  });

  it('caps quantity at available stock', async () => {
    h = await harness('instamart');
    const message = expectFail(
      await h.call('update_cart', {
        selectedAddressId: HOME_ADDRESS_ID,
        // spin_atta_10kg is seeded with 9 units.
        items: [{ spinId: 'spin_atta_10kg', quantity: 50 }],
      }),
    );
    expect(message).toContain('Only 9');
  });

  it('omits similarProducts entirely when there are none', async () => {
    h = await harness('instamart');
    const result = expectOk<Record<string, unknown>>(
      await h.call('search_products', { addressId: HOME_ADDRESS_ID, query: 'zzzznothing' }),
    );
    // Absence is meaningful — an empty array would be a different signal.
    expect('similarProducts' in result).toBe(false);
  });

  it('includes similarProducts when catalogue neighbours exist', async () => {
    h = await harness('instamart');
    const result = expectOk<Record<string, unknown>>(
      await h.call('search_products', { addressId: HOME_ADDRESS_ID, query: 'milk' }),
    );
    expect('similarProducts' in result).toBe(true);
  });
});

