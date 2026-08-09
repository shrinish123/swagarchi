import { describe, expect, it, vi } from 'vitest';
import { confirmArgs, runPaymentFlow, toPlacedUpiOrder } from '../src/payment.js';
import type { PaymentStatusRead, PlacedUpiOrder } from '../src/payment.js';
import type { SwiggyResult } from '../src/result.js';

const ORDER: PlacedUpiOrder = {
  orderId: '2410000000001',
  paasId: 'PAAS_TXN_12345',
  bridgeUrl: 'https://mcp.swiggy.com/pay/bridge/PAAS_TXN_12345',
  isQrFlow: false,
  pollingIntervalInMs: 5_000,
  maxTimeToPollForInMs: 60_000,
  addressId: 'addr_1',
  lat: 12.9352,
  lng: 77.6245,
};

function read(data: PaymentStatusRead): SwiggyResult<PaymentStatusRead> {
  // Note: `ok: true` even for a failed payment — a terminal payment failure is
  // still a successful status read. That is production's contract.
  return { ok: true, data, message: '', source: 'structuredContent', raw: { content: [] } };
}

function okResult(): SwiggyResult<unknown> {
  return { ok: true, data: {}, message: '', source: 'structuredContent', raw: { content: [] } };
}

/** A clock that jumps forward by whatever the flow sleeps. */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = 0;
  return {
    now: () => t,
    sleep: (ms) => {
      t += ms;
      return Promise.resolve();
    },
  };
}

describe('runPaymentFlow — terminal outcomes', () => {
  it('reports paid and does not re-confirm when the server already did', async () => {
    const confirmOrder = vi.fn<(args: Record<string, unknown>) => Promise<SwiggyResult<unknown>>>();
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () =>
        Promise.resolve(read({ status: 'success', terminal: true, confirmed: true })),
      confirmOrder,
      ...fakeClock(),
    });

    expect(outcome).toMatchObject({ status: 'paid', confirmed: true });
    // Double-confirming is harmless but pointless; it burns write quota.
    expect(confirmOrder).not.toHaveBeenCalled();
  });

  it('confirms itself when auto-confirm did not run', async () => {
    const confirmOrder = vi.fn().mockResolvedValue(okResult());
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () => Promise.resolve(read({ status: 'paid', terminal: true })),
      confirmOrder,
      ...fakeClock(),
    });

    expect(outcome.status).toBe('paid');
    expect(confirmOrder).toHaveBeenCalledTimes(1);
  });

  it('does NOT confirm a failed payment', async () => {
    // The retry path is a fresh get_payment_options, not a finalise.
    const confirmOrder = vi.fn();
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () =>
        Promise.resolve(read({ status: 'failed', terminal: true, isTerminalFailure: true })),
      confirmOrder,
      ...fakeClock(),
    });

    expect(outcome).toMatchObject({ status: 'failed', reason: 'failed' });
    expect(confirmOrder).not.toHaveBeenCalled();
  });

  it('never confirms a refund-initiated payment', async () => {
    // Money was debited and a refund is already moving. The order will never be
    // placed; confirming would be actively wrong.
    const confirmOrder = vi.fn();
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () => Promise.resolve(read({ status: 'refund-initiated', terminal: true })),
      confirmOrder,
      ...fakeClock(),
    });

    expect(outcome.status).toBe('refund-initiated');
    expect(confirmOrder).not.toHaveBeenCalled();
  });

  it('treats cart_changed as a failure, not a payment problem', async () => {
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () => Promise.resolve(read({ status: 'cart_changed', terminal: true })),
      confirmOrder: vi.fn(),
      ...fakeClock(),
    });
    expect(outcome).toMatchObject({ status: 'failed', reason: 'cart_changed' });
  });
});

describe('runPaymentFlow — the polling contract', () => {
  it('polls at the interval the server gave us, not faster', async () => {
    const clock = fakeClock();
    const sleep = vi.fn(clock.sleep);
    let polls = 0;
    await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () => {
        polls += 1;
        return Promise.resolve(
          read(polls < 3 ? { status: 'pending', terminal: false } : { status: 'success', terminal: true }),
        );
      },
      confirmOrder: vi.fn().mockResolvedValue(okResult()),
      now: clock.now,
      sleep,
    });

    // Never tight-loops: it is a ~19s long poll on the server side.
    for (const call of sleep.mock.calls) expect(call[0]).toBe(ORDER.pollingIntervalInMs);
  });

  it('stops at the window the server specified and finalises once', async () => {
    const clock = fakeClock();
    const confirmOrder = vi.fn().mockResolvedValue(okResult());
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () => Promise.resolve(read({ status: 'pending', terminal: false })),
      confirmOrder,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(outcome.status).toBe('timed-out');
    // A pending order must not linger in PENDING_PAYMENT — confirm exactly once.
    expect(confirmOrder).toHaveBeenCalledTimes(1);
    // 60s window at 5s intervals.
    expect(outcome.polls).toBeLessThanOrEqual(13);
    expect(clock.now()).toBeLessThanOrEqual(ORDER.maxTimeToPollForInMs);
  });

  it('keeps polling through a transient read failure', async () => {
    // A failed status read is not a failed payment; the money may still be
    // moving. Declaring an outcome we have not observed would be wrong.
    const clock = fakeClock();
    let polls = 0;
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () => {
        polls += 1;
        if (polls === 1) {
          return Promise.resolve({
            ok: false as const,
            error: {
              code: 'UPSTREAM_ERROR' as const,
              message: 'blip',
              reportId: undefined,
              retriable: true,
              httpStatus: 502,
            },
            source: 'transport' as const,
            raw: { content: [] },
          });
        }
        return Promise.resolve(read({ status: 'success', terminal: true, confirmed: true }));
      },
      confirmOrder: vi.fn(),
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(outcome.status).toBe('paid');
    expect(polls).toBe(2);
  });

  it('aborts on a non-retriable read failure', async () => {
    const outcome = await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus: () =>
        Promise.resolve({
          ok: false as const,
          error: {
            code: 'VALIDATION_ERROR' as const,
            message: 'Invalid paasId',
            reportId: undefined,
            retriable: false,
            httpStatus: undefined,
          },
          source: 'toolError' as const,
          raw: { content: [] },
        }),
      confirmOrder: vi.fn(),
      ...fakeClock(),
    });
    expect(outcome).toMatchObject({ status: 'error', message: 'Invalid paasId' });
  });
});

describe('the per-server confirm contract', () => {
  it('sends Food the address and coordinates', () => {
    // Without these the server cannot reconcile and a paid order stays pending.
    expect(confirmArgs(ORDER, 'food')).toEqual({
      orderId: ORDER.orderId,
      addressId: 'addr_1',
      lat: 12.9352,
      lng: 77.6245,
    });
  });

  it('sends Instamart the paasId instead', () => {
    expect(confirmArgs(ORDER, 'instamart')).toEqual({
      orderId: ORDER.orderId,
      paasId: ORDER.paasId,
    });
  });

  it('echoes the Food args on every poll, or the order stays pending', async () => {
    const checkStatus = vi.fn().mockResolvedValue(read({ status: 'success', terminal: true, confirmed: true }));
    await runPaymentFlow({
      order: ORDER,
      domain: 'food',
      checkStatus,
      confirmOrder: vi.fn(),
      ...fakeClock(),
    });
    expect(checkStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        paasId: ORDER.paasId,
        orderId: ORDER.orderId,
        addressId: 'addr_1',
        lat: 12.9352,
        lng: 77.6245,
      }),
    );
  });
});

describe('toPlacedUpiOrder', () => {
  it('reads the place-order payload', () => {
    const parsed = toPlacedUpiOrder({
      orderId: '241',
      paasId: 'PAAS_TXN_1',
      bridgeUrl: 'https://x',
      isQrFlow: true,
      pollingIntervalInMs: 5000,
      maxTimeToPollForInMs: 300000,
      addressId: 'a',
      lat: 1,
      lng: 2,
    });
    expect(parsed).toMatchObject({ orderId: '241', isQrFlow: true, maxTimeToPollForInMs: 300000 });
  });

  it('returns undefined for a Cash order, which has no payment leg', () => {
    expect(toPlacedUpiOrder({ orderId: '241', status: 'CONFIRMED' })).toBeUndefined();
    expect(toPlacedUpiOrder(undefined)).toBeUndefined();
  });

  it('falls back to the documented windows when the server omits them', () => {
    const parsed = toPlacedUpiOrder({ orderId: '241', paasId: 'p' });
    expect(parsed?.pollingIntervalInMs).toBe(5_000);
    expect(parsed?.maxTimeToPollForInMs).toBe(60_000);
  });
});
