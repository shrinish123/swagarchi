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

/**
 * Every test here pins an envelope deviation from the uniform contract. If one
 * of these starts failing because the mock got "tidier", the mock has stopped
 * being useful — the deviations are the product.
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
    cartItems: [{ itemId: CHICKEN_BIRYANI_ID, quantity: 1 }],
  });
}

describe('envelope quirk — data is sometimes a bare array', () => {
  it('returns get_addresses data as an array, not an object', async () => {
    h = await harness('food');
    const envelope = await h.call('get_addresses');
    expect(envelope.success).toBe(true);
    if (!envelope.success) return;
    // The recipe does `addresses.data.find(...)`. A normalizer that assumes
    // `data` is always a record breaks right here.
    expect(Array.isArray(envelope.data)).toBe(true);
  });

  it('returns fetch_food_coupons data as an array too', async () => {
    h = await harness('food');
    const envelope = await h.call('fetch_food_coupons');
    if (!envelope.success) throw new Error('expected success');
    expect(Array.isArray(envelope.data)).toBe(true);
  });

  it('returns search_restaurants data as an object keyed by restaurants', async () => {
    h = await harness('food');
    const envelope = await h.call('search_restaurants', {
      addressId: HOME_ADDRESS_ID,
      query: 'biryani',
    });
    if (!envelope.success) throw new Error('expected success');
    // Same server, same call shape, opposite container. This inconsistency is
    // real and a client must handle both.
    expect(Array.isArray(envelope.data)).toBe(false);
    expect(envelope.data).toHaveProperty('restaurants');
  });
});

describe('envelope quirk — get_food_cart shape varies by UPI whitelist', () => {
  it('omits availablePaymentMethods for a whitelisted user', async () => {
    h = await harness('food', { upiWhitelisted: true });
    await seedCart(h);
    const data = expectOk<Record<string, unknown>>(
      await h.call('get_food_cart', { addressId: HOME_ADDRESS_ID }),
    );
    expect(data['addressId']).toBe(HOME_ADDRESS_ID);
    expect('availablePaymentMethods' in data).toBe(false);
    expect('paymentOptions' in data).toBe(false);
  });

  it('includes availablePaymentMethods inline for a non-whitelisted user', async () => {
    h = await harness('food', { upiWhitelisted: false });
    await seedCart(h);
    const data = expectOk<Record<string, unknown>>(
      await h.call('get_food_cart', { addressId: HOME_ADDRESS_ID }),
    );
    expect(data['availablePaymentMethods']).toEqual(['Cash']);
    expect(data['paymentOptions']).toBeDefined();
  });
});

describe('envelope quirk — success:false as a valid business state', () => {
  it('reports "no payment methods" via a failure envelope, not a tool error', async () => {
    h = await harness('food');
    // Empty cart → genuinely no payable methods.
    const envelope = await h.call('get_payment_options', { addressId: HOME_ADDRESS_ID });
    expect(envelope.success).toBe(false);
    expect(expectFail(envelope)).toBe('No payment methods available for this cart');
  });

  it('echoes addressId only when the caller supplied one', async () => {
    h = await harness('food');
    await seedCart(h);

    const withAddress = expectOk<Record<string, unknown>>(
      await h.call('get_payment_options', { addressId: HOME_ADDRESS_ID }),
    );
    expect(withAddress['addressId']).toBe(HOME_ADDRESS_ID);

    const withoutAddress = expectOk<Record<string, unknown>>(
      await h.call('get_payment_options', {}),
    );
    expect('addressId' in withoutAddress).toBe(false);
  });
});

describe('envelope quirk — check_payment_status returns success:true on payment failure', () => {
  it('reports a failed payment as a successful status read', async () => {
    h = await harness('food', { paymentOutcome: 'failed' });
    await seedCart(h);
    const order = expectOk<{ paasId: string; orderId: string }>(
      await h.call('place_food_order', {
        addressId: HOME_ADDRESS_ID,
        paymentMethod: 'UPI',
        intentApp: 'com.phonepe.app',
      }),
    );

    const envelope = await h.call('check_payment_status', {
      paasId: order.paasId,
      orderId: order.orderId,
      addressId: HOME_ADDRESS_ID,
      lat: 12.9352,
      lng: 77.6245,
    });

    // Top-level success is TRUE. The outcome lives on data.status. A client
    // that branches on `success` concludes the payment worked.
    expect(envelope.success).toBe(true);
    const data = expectOk<{ status: string; isTerminalFailure: boolean }>(envelope);
    expect(data.status).toBe('failed');
    expect(data.isTerminalFailure).toBe(true);
  });

  it('still uses a real failure envelope for a bad paasId', async () => {
    h = await harness('food');
    const envelope = await h.call('check_payment_status', { paasId: 'PayWithQR' });
    // A transport/tool error — distinct from a terminal payment failure.
    expect(envelope.success).toBe(false);
    expect(expectFail(envelope)).toContain('Invalid paasId');
  });

  it('reports refund-initiated as terminal failure without confirming the order', async () => {
    h = await harness('food', { paymentOutcome: 'refund-initiated' });
    await seedCart(h);
    const order = expectOk<{ paasId: string; orderId: string }>(
      await h.call('place_food_order', {
        addressId: HOME_ADDRESS_ID,
        paymentMethod: 'UPI',
        intentApp: 'com.phonepe.app',
      }),
    );

    const data = expectOk<Record<string, unknown>>(
      await h.call('check_payment_status', {
        paasId: order.paasId,
        orderId: order.orderId,
        addressId: HOME_ADDRESS_ID,
        lat: 12.9352,
        lng: 77.6245,
      }),
    );
    expect(data['status']).toBe('refund-initiated');
    expect(data['isTerminalFailure']).toBe(true);
    // A refund-initiated payment is never placed, so auto-confirm must not run.
    expect('confirmed' in data).toBe(false);
  });
});

describe('envelope quirk — failure envelopes carrying extra keys', () => {
  it('keeps error.message as the only guaranteed field', async () => {
    h = await harness('food');
    const envelope = await h.call('search_restaurants', {
      addressId: 'addr_nope',
      query: 'biryani',
    });
    expect(envelope.success).toBe(false);
    if (envelope.success) return;
    expect(typeof envelope.error.message).toBe('string');
    // reportLink / reportHint are optional and absent unless Swiggy captured a
    // bundle — a client must not require them.
    expect(envelope.error.reportLink).toBeUndefined();
  });
});

describe('envelope delivery', () => {
  it('ships the envelope in a text content block by default', async () => {
    h = await harness('food');
    const result = await h.raw('get_addresses');
    expect(result.content?.[0]?.type).toBe('text');
    // structuredContent is NOT populated by default: a client that leans on it
    // would pass here and fail against the live server.
    expect(result.structuredContent).toBeUndefined();
  });

  it('can also populate structuredContent when explicitly opted in', async () => {
    h = await harness('food', { envelopeDelivery: 'both' });
    const result = await h.raw('get_addresses');
    expect(result.content?.[0]?.type).toBe('text');
    expect(result.structuredContent).toBeDefined();
  });
});
