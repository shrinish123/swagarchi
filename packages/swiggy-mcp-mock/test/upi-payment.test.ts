import { afterEach, describe, expect, it } from 'vitest';
import { manualClock } from '../src/index.js';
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

interface UpiOrder {
  orderId: string;
  paasId: string;
  bridgeUrl: string;
  isQrFlow: boolean;
  status: string;
  pollingIntervalInMs: number;
  maxTimeToPollForInMs: number;
  lat: number;
  lng: number;
}

async function placeUpiFoodOrder(
  harnessRef: Harness,
  args: Record<string, unknown> = { intentApp: 'com.phonepe.app' },
): Promise<UpiOrder> {
  await harnessRef.call('update_food_cart', {
    restaurantId: MEGHANA_ID,
    addressId: HOME_ADDRESS_ID,
    cartItems: [{ menu_item_id: CHICKEN_BIRYANI_ID, quantity: 1 }],
  });
  return expectOk<UpiOrder>(
    await harnessRef.call('place_food_order', {
      addressId: HOME_ADDRESS_ID,
      paymentMethod: 'UPI',
      ...args,
    }),
  );
}

describe('UPI — the headless flow', () => {
  it('creates the order in PENDING_PAYMENT and returns a bridgeUrl', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h);

    expect(order.status).toBe('PENDING_PAYMENT');
    expect(order.paasId).toMatch(/^PAAS_TXN_/);
    // The headless client shares this link; it must be present for BOTH the
    // app-intent and the scan-QR pick.
    expect(order.bridgeUrl).toContain('https://');
    expect(order.pollingIntervalInMs).toBeGreaterThan(0);
    expect(order.maxTimeToPollForInMs).toBeGreaterThan(0);
  });

  it('returns the same bridgeUrl shape for the scan-QR pick', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h, { generateUPIQR: true });
    expect(order.isQrFlow).toBe(true);
    expect(order.bridgeUrl).toContain('https://');
    // Scan-QR gets the longer polling window (~5 min vs ~1 min for an intent).
    expect(order.maxTimeToPollForInMs).toBe(300_000);
  });

  it('gives an app intent the shorter polling window', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h);
    expect(order.isQrFlow).toBe(false);
    expect(order.maxTimeToPollForInMs).toBe(60_000);
  });

  it('does not place the order until the payment settles', async () => {
    const clock = manualClock();
    h = await harness('food', { clock, paymentOutcome: 'success', paymentResolveAfterMs: 30_000 });
    const order = await placeUpiFoodOrder(h);

    const pending = expectOk<{ status: string; terminal: boolean }>(
      await h.call('check_payment_status', {
        paasId: order.paasId,
        orderId: order.orderId,
        addressId: HOME_ADDRESS_ID,
        lat: order.lat,
        lng: order.lng,
      }),
    );
    expect(pending.status).toBe('pending');
    expect(pending.terminal).toBe(false);

    const stillPending = expectOk<{ status: string }>(
      await h.call('get_food_order_details', { orderId: order.orderId }),
    );
    expect(stillPending.status).toBe('PENDING_PAYMENT');

    clock.advance(31_000);

    const settled = expectOk<{ status: string; terminal: boolean; confirmed?: boolean }>(
      await h.call('check_payment_status', {
        paasId: order.paasId,
        orderId: order.orderId,
        addressId: HOME_ADDRESS_ID,
        lat: order.lat,
        lng: order.lng,
      }),
    );
    expect(settled.status).toBe('success');
    expect(settled.terminal).toBe(true);
    expect(settled.confirmed).toBe(true);
  });
});

describe('UPI — Food reconciliation contract', () => {
  it('leaves the order pending when the caller omits addressId/lat/lng', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h);

    // Food's auto-confirm needs orderId + addressId + lat + lng echoed. Without
    // them the server genuinely cannot reconcile, and the order stays pending
    // even though the payment succeeded — exactly what the docs warn about.
    const status = expectOk<{ status: string; confirmed?: boolean }>(
      await h.call('check_payment_status', { paasId: order.paasId }),
    );
    expect(status.status).toBe('success');
    expect(status.confirmed).toBeUndefined();

    const details = expectOk<{ status: string }>(
      await h.call('get_food_order_details', { orderId: order.orderId }),
    );
    expect(details.status).toBe('PENDING_PAYMENT');
  });

  it('confirms when the caller does echo them', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h);

    expectOk(
      await h.call('check_payment_status', {
        paasId: order.paasId,
        orderId: order.orderId,
        addressId: HOME_ADDRESS_ID,
        lat: order.lat,
        lng: order.lng,
      }),
    );

    const details = expectOk<{ status: string }>(
      await h.call('get_food_order_details', { orderId: order.orderId }),
    );
    expect(details.status).toBe('CONFIRMED');
  });

  it('accepts confirm_order with orderId + addressId + lat + lng, and is idempotent', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h);

    const first = expectOk<{ status: string; alreadyConfirmed: boolean }>(
      await h.call('confirm_order', {
        orderId: order.orderId,
        addressId: HOME_ADDRESS_ID,
        lat: order.lat,
        lng: order.lng,
      }),
    );
    expect(first.status).toBe('CONFIRMED');
    expect(first.alreadyConfirmed).toBe(false);

    const second = expectOk<{ status: string; alreadyConfirmed: boolean }>(
      await h.call('confirm_order', {
        orderId: order.orderId,
        addressId: HOME_ADDRESS_ID,
        lat: order.lat,
        lng: order.lng,
      }),
    );
    expect(second.status).toBe('CONFIRMED');
    expect(second.alreadyConfirmed).toBe(true);
  });

  it('rejects a confirm_order whose addressId does not match the order', async () => {
    h = await harness('food');
    const order = await placeUpiFoodOrder(h);
    const message = expectFail(
      await h.call('confirm_order', {
        orderId: order.orderId,
        addressId: 'addr_01HXYZWORK',
        lat: order.lat,
        lng: order.lng,
      }),
    );
    expect(message).toContain('does not match');
  });
});

describe('UPI — Instamart reconciliation contract', () => {
  it('uses orderId + paasId, not lat/lng', async () => {
    h = await harness('instamart');
    await h.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
    });
    const order = expectOk<{ orderId: string; paasId: string; status: string }>(
      await h.call('checkout', {
        addressId: HOME_ADDRESS_ID,
        paymentMethod: 'UPI',
        intentApp: 'com.phonepe.app',
      }),
    );
    expect(order.status).toBe('PENDING_PAYMENT');

    const confirmed = expectOk<{ status: string }>(
      await h.call('confirm_order', { orderId: order.orderId, paasId: order.paasId }),
    );
    expect(confirmed.status).toBe('CONFIRMED');
  });

  it('reconciles from paasId alone on check_payment_status', async () => {
    h = await harness('instamart');
    await h.call('update_cart', {
      selectedAddressId: HOME_ADDRESS_ID,
      items: [{ spinId: 'spin_atta_5kg', quantity: 1 }],
    });
    const order = expectOk<{ orderId: string; paasId: string }>(
      await h.call('checkout', {
        addressId: HOME_ADDRESS_ID,
        paymentMethod: 'UPI',
        intentApp: 'com.phonepe.app',
      }),
    );

    // Unlike Food, no address echo is required.
    const status = expectOk<{ confirmed?: boolean }>(
      await h.call('check_payment_status', { paasId: order.paasId }),
    );
    expect(status.confirmed).toBe(true);
  });

  it('rejects a paasId that belongs to a different order', async () => {
    h = await harness('instamart');
    const message = expectFail(
      await h.call('confirm_order', { orderId: '999', paasId: 'PAAS_TXN_00000' }),
    );
    expect(message).toContain('Invalid paasId');
  });
});

describe('UPI — terminal outcomes', () => {
  const cases = [
    { outcome: 'failed', expectStatus: 'FAILED' },
    { outcome: 'cancelled', expectStatus: 'CANCELLED' },
    { outcome: 'cart_changed', expectStatus: 'FAILED' },
  ] as const;

  for (const { outcome, expectStatus } of cases) {
    it(`finalizes a ${outcome} payment out of PENDING_PAYMENT`, async () => {
      h = await harness('food', { paymentOutcome: outcome });
      const order = await placeUpiFoodOrder(h);

      const status = expectOk<{ status: string; isTerminalFailure: boolean }>(
        await h.call('check_payment_status', {
          paasId: order.paasId,
          orderId: order.orderId,
          addressId: HOME_ADDRESS_ID,
          lat: order.lat,
          lng: order.lng,
        }),
      );
      expect(status.status).toBe(outcome);
      expect(status.isTerminalFailure).toBe(true);

      // Finalized either way — an order must never linger in PENDING_PAYMENT.
      const details = expectOk<{ status: string }>(
        await h.call('get_food_order_details', { orderId: order.orderId }),
      );
      expect(details.status).toBe(expectStatus);
    });
  }

  it('never places a refund-initiated order', async () => {
    h = await harness('food', { paymentOutcome: 'refund-initiated' });
    const order = await placeUpiFoodOrder(h);

    await h.call('check_payment_status', {
      paasId: order.paasId,
      orderId: order.orderId,
      addressId: HOME_ADDRESS_ID,
      lat: order.lat,
      lng: order.lng,
    });

    const details = expectOk<{ status: string }>(
      await h.call('get_food_order_details', { orderId: order.orderId }),
    );
    expect(details.status).not.toBe('CONFIRMED');
  });

  it('counts polls so a test can prove the client is not tight-looping', async () => {
    const clock = manualClock();
    h = await harness('food', { clock, paymentResolveAfterMs: 60_000 });
    const order = await placeUpiFoodOrder(h);

    for (let i = 0; i < 3; i++) {
      await h.call('check_payment_status', { paasId: order.paasId });
    }
    expect(h.mock.world.getPayment(order.paasId)?.pollCount).toBe(3);
  });
});
