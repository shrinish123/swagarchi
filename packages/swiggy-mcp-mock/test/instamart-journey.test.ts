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

    // 16 advertised on the index page, plus get_delivery_status (widget-only)
    // and the gated apply_coupon / list_coupons pair.
    expect(names).toEqual([
      'apply_coupon',
      'check_payment_status',
      'checkout',
      'clear_cart',
      'confirm_order',
      'create_address',
      'delete_address',
      'get_addresses',
      'get_cart',
      'get_delivery_status',
      'get_order_details',
      'get_orders',
      'get_payment_options',
      'list_coupons',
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

    const addresses = expectOk<Array<{ id: string }>>(await h.call('get_addresses'));
    expect(Array.isArray(addresses)).toBe(true);

    const found = expectOk<{ products: Array<{ variations: Array<{ spinId: string }> }> }>(
      await h.call('search_products', { addressId: HOME_ADDRESS_ID, query: 'milk' }),
    );
    const spinId = found.products[0]?.variations[0]?.spinId;
    expect(spinId).toBeDefined();

    expectOk(
      await h.call('update_cart', {
        selectedAddressId: HOME_ADDRESS_ID,
        items: [{ spinId, quantity: 4 }],
      }),
    );

    const cart = expectOk<{ items: unknown[]; meetsMinimum: boolean }>(await h.call('get_cart'));
    expect(cart.items).toHaveLength(1);
    expect(cart.meetsMinimum).toBe(true);

    const order = expectOk<{ orderId: string; status: string }>(
      await h.call('checkout', { addressId: HOME_ADDRESS_ID, paymentMethod: 'Cash' }),
    );
    expect(order.status).toBe('CONFIRMED');

    const tracked = expectOk<{ status: string; etaMins: number }>(
      await h.call('track_order', { orderId: order.orderId }),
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

describe('Instamart — gated coupon tools', () => {
  it('refuses coupon tools for a non-whitelisted account', async () => {
    h = await harness('instamart', { couponsWhitelisted: false });
    expect(expectFail(await h.call('list_coupons'))).toContain('not enabled');
    expect(expectFail(await h.call('apply_coupon', { code: 'INSTA50' }))).toContain('not enabled');
  });

  it('serves them for a whitelisted account', async () => {
    h = await harness('instamart', { couponsWhitelisted: true });
    const coupons = expectOk<{ coupons: unknown[] }>(await h.call('list_coupons'));
    expect(coupons.coupons.length).toBeGreaterThan(0);
  });
});

describe('Instamart — address management', () => {
  it('creates and deletes an address', async () => {
    h = await harness('instamart');
    const created = expectOk<{ id: string }>(
      await h.call('create_address', { label: 'PG', address: '12, 5th Cross, HSR Layout' }),
    );
    expect(created.id).toMatch(/^addr_/);

    const after = expectOk<Array<{ id: string }>>(await h.call('get_addresses'));
    expect(after.some((a) => a.id === created.id)).toBe(true);

    expectOk(await h.call('delete_address', { addressId: created.id }));
    const final = expectOk<Array<{ id: string }>>(await h.call('get_addresses'));
    expect(final.some((a) => a.id === created.id)).toBe(false);
  });
});
