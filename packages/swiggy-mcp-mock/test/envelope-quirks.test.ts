import { afterEach, describe, expect, it } from 'vitest';
import { deliveryFor } from '../src/index.js';
import {
  CHICKEN_BIRYANI_ID,
  HOME_ADDRESS_ID,
  MEGHANA_ID,

  expectOk,
  harness,
  readResponse,
} from './helpers.js';
import type { Harness } from './helpers.js';

/**
 * Every test here pins a response-shape deviation **measured against live
 * production** on 2026-08-09 (ADR 0005), not one read from the docs. If one
 * starts failing because the mock got "tidier", the mock has stopped being
 * useful — the deviations are the product.
 */

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function seedCart(harnessRef: Harness): Promise<void> {
  await harnessRef.call('update_food_cart', {
    restaurantId: MEGHANA_ID,
    addressId: HOME_ADDRESS_ID,
    cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1 }],
  });
}

describe('delivery mode varies per tool — the headline finding', () => {
  it('ships Food reads as prose + structuredContent, with no envelope', async () => {
    h = await harness('food');
    const result = await h.raw('get_addresses');

    // The text block is prose for the model, NOT JSON. A client that calls
    // JSON.parse on it throws — which is exactly how we discovered this.
    const text = result.content?.[0];
    expect(text?.type).toBe('text');
    expect(() => JSON.parse((text as { text: string }).text) as unknown).toThrow();

    // The payload lives here instead, and is NOT wrapped in {success, data}.
    expect(result.structuredContent).toBeDefined();
    expect(result.structuredContent).toHaveProperty('addresses');
    expect(result.structuredContent).not.toHaveProperty('success');
    expect(result.structuredContent).not.toHaveProperty('data');
  });

  it('splits delivery by outcome on three Instamart tools: structured success, envelope failure', async () => {
    // The headline finding, as re-measured 2026-08-16. It used to be that
    // these three shipped the JSON envelope for everything. Swiggy moved the
    // success path to structuredContent and left failures on the envelope, so
    // the mode is chosen per OUTCOME, not per tool — and a client that cached
    // "search_products is an envelope tool" now reads success wrongly.
    h = await harness('instamart');

    for (const tool of ['search_products', 'your_go_to_items', 'get_cart']) {
      const args = tool === 'get_cart' ? {} : { addressId: HOME_ADDRESS_ID, query: 'milk' };
      const result = await h.raw(tool, args);
      expect(result.structuredContent, `${tool} success should be structured`).toBeDefined();
    }

    // Failure on the same tools still carries the documented envelope as JSON
    // text — no Report ID prose, unlike every Food tool.
    //
    // A *bad* address rather than a missing one: omitting a required argument
    // is rejected by the schema at the protocol layer and never reaches the
    // envelope renderer at all.
    for (const tool of ['search_products', 'your_go_to_items']) {
      const result = await h.raw(tool, { addressId: 'addr_does_not_exist', query: 'milk' });
      expect(result.isError, `${tool} failure should set isError`).toBe(true);
      const parsed = JSON.parse((result.content?.[0] as { text: string }).text) as {
        success: boolean;
        error: { message: string };
      };
      expect(parsed.success, `${tool} failure should carry the envelope`).toBe(false);
      expect(parsed.error.message).toBeTruthy();
    }
  });

  it('mixes modes within the Instamart server, and within a single tool', () => {
    // Why a client cannot pick one strategy per server — or per tool.
    // Re-measured 2026-08-16: the split is per SERVER, and per OUTCOME within
    // it. Instamart sends the envelope AND a structured payload on success;
    // on failure it repeats the whole envelope in structuredContent.
    for (const tool of ['get_addresses', 'get_orders', 'search_products', 'get_cart']) {
      expect(deliveryFor('instamart', tool), tool).toEqual({
        success: 'both',
        failure: 'envelopeBoth',
      });
    }
    // Food is the other shape entirely, on the same protocol.
    expect(deliveryFor('food', 'get_addresses')).toEqual({
      success: 'structured',
      failure: 'toolError',
    });
  });

  it('is readable by the three-step rule a real normalizer needs', async () => {
    h = await harness('instamart');
    // Same reader, both modes, no per-tool special-casing at the call site.
    const structured = readResponse(await h.raw('get_addresses'));
    const envelope = readResponse(await h.raw('get_cart'));
    expect(structured.success).toBe(true);
    expect(structured.data).toHaveProperty('addresses');
    expect(envelope.success).toBe(true);
    expect(envelope.data).toHaveProperty('cartAbsent');
  });
});

describe('list payloads are keyed, never bare arrays', () => {
  it('keys get_addresses under `addresses` with pagination alongside', async () => {
    h = await harness('food');
    // The recipe's `addresses.data.find(...)` cannot work — and structured
    // content must be an object anyway, which is why production keys everything.
    const data = expectOk<{ addresses: unknown[]; total: number; pagination: unknown }>(
      await h.call('get_addresses'),
    );
    expect(Array.isArray(data.addresses)).toBe(true);
    expect(data.pagination).toBeDefined();
    expect(typeof data.total).toBe('number');
  });

  it('keys search_restaurants under `restaurants` with total and query', async () => {
    h = await harness('food');
    const data = expectOk<{ restaurants: unknown[]; total: number; query: string }>(
      await h.call('search_restaurants', { addressId: HOME_ADDRESS_ID, query: 'biryani' }),
    );
    expect(Array.isArray(data.restaurants)).toBe(true);
    expect(data.query).toBe('biryani');
  });

  it('returns the sectioned coupon wrapper even when there are no coupons', async () => {
    h = await harness('food', { seed: 'no-coupons' });
    h.mock.world.foodCoupons.length = 0;
    const data = expectOk<{
      status_message: string;
      coupon_sections: unknown[];
      summary: { total_coupons: number; sections_count: number };
    }>(
      await h.call('fetch_food_coupons', {
        addressId: HOME_ADDRESS_ID,
        restaurantId: MEGHANA_ID,
      }),
    );
    // Re-measured 2026-08-16: production wraps coupons in `coupon_sections`
    // and reports counts under `summary`. The empty case still carries the
    // wrapper — it is an empty array, not an absent one, so a client keying on
    // `coupon_sections` works whether or not coupons exist.
    expect(data.coupon_sections).toHaveLength(0);
    expect(data.summary.total_coupons).toBe(0);
    expect(data.summary.sections_count).toBe(0);
    expect(data.status_message).toBeTruthy();
  });
});

describe('field types that are not what you would guess', () => {
  it('returns numeric-looking restaurant fields as strings', async () => {
    h = await harness('food');
    const data = expectOk<{ restaurants: Array<Record<string, unknown>> }>(
      await h.call('search_restaurants', { addressId: HOME_ADDRESS_ID, query: 'biryani' }),
    );
    const first = data.restaurants[0] ?? {};
    expect(typeof first['totalRatings']).toBe('string');
    expect(typeof first['costForTwo']).toBe('string');
    // But avgRating really is a number, so you cannot assume either way.
    expect(typeof first['avgRating']).toBe('number');
    // `avgRating`, not `rating`; `areaName`, not `area`.
    expect(first).toHaveProperty('areaName');
    expect(first).not.toHaveProperty('rating');
  });

  it('returns menu-item inStock as a number, not a boolean', async () => {
    h = await harness('food');
    const data = expectOk<{ categories: Array<{ items: Array<Record<string, unknown>> }> }>(
      await h.call('get_restaurant_menu', {
        addressId: HOME_ADDRESS_ID,
        restaurantId: MEGHANA_ID,
      }),
    );
    const item = data.categories[0]?.items[0] ?? {};
    expect(typeof item['inStock']).toBe('number');
  });

  it('keys menu categories by `title`, not `name`', async () => {
    h = await harness('food');
    const data = expectOk<{ categories: Array<Record<string, unknown>> }>(
      await h.call('get_restaurant_menu', {
        addressId: HOME_ADDRESS_ID,
        restaurantId: MEGHANA_ID,
      }),
    );
    expect(data.categories[0]).toHaveProperty('title');
    expect(data.categories[0]).toHaveProperty('categoryId');
    expect(data.categories[0]).not.toHaveProperty('name');
  });

  it('nests Instamart prices and reports stock via isInStockAndAvailable', async () => {
    h = await harness('instamart');
    const data = expectOk<{
      products: Array<{ variations: Array<Record<string, unknown>> }>;
    }>(await h.call('search_products', { addressId: HOME_ADDRESS_ID, query: 'milk' }));
    const variation = data.products[0]?.variations[0] ?? {};
    expect(variation['price']).toHaveProperty('mrp');
    expect(variation['price']).toHaveProperty('offerPrice');
    expect(variation['price']).toHaveProperty('unitLevelPrice');
    expect(typeof variation['isInStockAndAvailable']).toBe('boolean');
    // The flat `price` / `inStock` the docs imply do not exist at this level.
    expect(typeof variation['price']).not.toBe('number');
  });

  it('returns Instamart cartTotalAmount as a string', async () => {
    h = await harness('instamart');
    const data = expectOk<{ cartTotalAmount: string; cartAbsent: boolean }>(
      await h.call('get_cart'),
    );
    expect(typeof data.cartTotalAmount).toBe('string');
    expect(data.cartAbsent).toBe(true);
  });
});

describe('business states and failures', () => {
  it('returns SUCCESS with an empty allMethods when no payment is possible', async () => {
    h = await harness('food');
    // MEASURED CORRECTION: the reference page says this returns success:false
    // for "no methods available". Live returns success WITH an empty list and a
    // null amount. A client branching on `success` never renders the empty state.
    const result = await h.call('get_payment_options', { addressId: HOME_ADDRESS_ID });
    expect(result.success).toBe(true);
    const data = expectOk<{ allMethods: unknown[]; paymentAmount: null }>(result);
    expect(data.allMethods).toEqual([]);
    expect(data.paymentAmount).toBeNull();
    expect(result.message).toContain('No payment options are available');
  });

  it('surfaces a domain failure exactly as production does', async () => {
    h = await harness('food');
    const result = await h.raw('search_restaurants', { addressId: 'addr_nope', query: 'x' });

    // Measured against live: isError is set, structuredContent is present but
    // EMPTY, and the prose carries a Report ID plus boilerplate. The empty-but-
    // present payload is why "structuredContent exists ⇒ success" is wrong.
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({});

    const text = (result.content?.[0] as { text: string }).text;
    expect(text.split('\n')[0]).toContain('Invalid addressId');
    expect(text).toMatch(/Report ID: ERR-[A-Z0-9]+-[A-Z0-9]+/);
    expect(text).toContain('mcp-support@swiggy.in');
  });

  it('still returns success:true on a FAILED payment — read data.status', async () => {
    h = await harness('food', { paymentOutcome: 'failed' });
    await seedCart(h);
    const order = expectOk<{ paasId: string; orderId: string; lat: number; lng: number }>(
      await h.call('place_food_order', {
        addressId: HOME_ADDRESS_ID,
        paymentMethod: 'UPI',
        intentApp: 'com.phonepe.app',
      }),
    );

    const status = await h.call('check_payment_status', {
      paasId: order.paasId,
      orderId: order.orderId,
      addressId: HOME_ADDRESS_ID,
      lat: order.lat,
      lng: order.lng,
    });

    // The read succeeded. The payment did not. Branching on the former reports
    // a failed payment as a placed order.
    expect(status.success).toBe(true);
    const data = expectOk<{ status: string; isTerminalFailure: boolean }>(status);
    expect(data.status).toBe('failed');
    expect(data.isTerminalFailure).toBe(true);
  });
});
