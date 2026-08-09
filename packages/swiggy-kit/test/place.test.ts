import { describe, expect, it, vi } from 'vitest';
import { extractOrderRefs, placeOrderSafely } from '../src/place.js';
import type { OrderRef } from '../src/place.js';
import type { SwiggyResult } from '../src/result.js';

/**
 * The single most consequential thing in this package. A bug here charges a
 * real person twice and sends them dinner they did not order.
 */

const noSleep = (): Promise<void> => Promise.resolve();

function ok<T>(data: T): SwiggyResult<T> {
  return { ok: true, data, message: '', source: 'structuredContent', raw: { content: [] } };
}

function fail(code: string, retriable: boolean): SwiggyResult<never> {
  return {
    ok: false,
    error: { code: code as never, message: code, reportId: undefined, retriable, httpStatus: undefined },
    source: 'toolError',
    raw: { content: [], isError: true },
  };
}

describe('placeOrderSafely — the 5xx-but-placed trap', () => {
  it('reports success when the order landed despite the error', async () => {
    // Production's worst case: the write committed, the response did not.
    const place = vi.fn<() => Promise<SwiggyResult<unknown>>>().mockResolvedValue(
      fail('UPSTREAM_ERROR', true),
    );
    const checkPlaced = vi.fn<() => Promise<OrderRef[]>>().mockResolvedValue([
      { orderId: '2410000000001', status: 'CONFIRMED' },
    ]);

    const outcome = await placeOrderSafely({ place, checkPlaced, sleep: noSleep });

    expect(outcome.status).toBe('placed-despite-error');
    if (outcome.status === 'placed-despite-error') {
      expect(outcome.orderId).toBe('2410000000001');
    }
    // The crucial assertion: placement was attempted exactly once.
    expect(place).toHaveBeenCalledTimes(1);
  });

  it('ignores pre-existing orders when deciding whether ours landed', async () => {
    // Without knownOrderIds, a user's lunch from an hour ago reads as our
    // successful placement and we report a false success.
    const place = vi.fn<() => Promise<SwiggyResult<unknown>>>().mockResolvedValue(
      fail('UPSTREAM_ERROR', true),
    );
    const checkPlaced = vi.fn<() => Promise<OrderRef[]>>()
      .mockResolvedValue([{ orderId: 'older-order' }]);

    const outcome = await placeOrderSafely({
      place,
      checkPlaced,
      knownOrderIds: ['older-order'],
      maxAttempts: 1,
      sleep: noSleep,
    });

    expect(outcome.status).toBe('not-placed');
  });

  it('retries only after confirming nothing landed', async () => {
    const place = vi.fn<() => Promise<SwiggyResult<unknown>>>()
      .mockResolvedValueOnce(fail('UPSTREAM_ERROR', true))
      .mockResolvedValueOnce(ok({ orderId: 'new' }));
    const checkPlaced = vi.fn<() => Promise<OrderRef[]>>().mockResolvedValue([]);

    const outcome = await placeOrderSafely({ place, checkPlaced, sleep: noSleep });

    expect(outcome.status).toBe('placed');
    expect(place).toHaveBeenCalledTimes(2);
    // Verification happened between the two attempts, not after.
    expect(checkPlaced).toHaveBeenCalledTimes(1);
  });

  it('never verifies or retries a terminal failure', async () => {
    // A closed restaurant means no order exists and never will; checking would
    // waste quota against a stricter write budget.
    const place = vi.fn<() => Promise<SwiggyResult<unknown>>>().mockResolvedValue(
      fail('RESTAURANT_CLOSED', false),
    );
    const checkPlaced = vi.fn<() => Promise<OrderRef[]>>().mockResolvedValue([]);

    const outcome = await placeOrderSafely({ place, checkPlaced, sleep: noSleep });

    expect(outcome.status).toBe('not-placed');
    expect(place).toHaveBeenCalledTimes(1);
    expect(checkPlaced).not.toHaveBeenCalled();
  });

  it('stops as INDETERMINATE when it cannot see the order list', async () => {
    // The subtle one. If verification itself fails we do not know whether an
    // order exists — and retrying then risks the duplicate this whole module
    // exists to prevent. Stopping and asking is the only safe move.
    const place = vi.fn<() => Promise<SwiggyResult<unknown>>>().mockResolvedValue(
      fail('UPSTREAM_ERROR', true),
    );
    const checkPlaced = vi.fn<() => Promise<OrderRef[]>>()
      .mockRejectedValue(new Error('orders endpoint down'));

    const outcome = await placeOrderSafely({ place, checkPlaced, sleep: noSleep });

    expect(outcome.status).toBe('indeterminate');
    expect(place).toHaveBeenCalledTimes(1);
  });

  it('gives up rather than placing a third time', async () => {
    const place = vi.fn<() => Promise<SwiggyResult<unknown>>>().mockResolvedValue(
      fail('UPSTREAM_ERROR', true),
    );
    const checkPlaced = vi.fn<() => Promise<OrderRef[]>>().mockResolvedValue([]);

    const outcome = await placeOrderSafely({
      place,
      checkPlaced,
      maxAttempts: 2,
      sleep: noSleep,
    });

    expect(outcome.status).toBe('not-placed');
    expect(place).toHaveBeenCalledTimes(2);
  });

  it('waits before checking, because the write may not be visible yet', async () => {
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    await placeOrderSafely({
      place: () => Promise.resolve(fail('UPSTREAM_ERROR', true)),
      checkPlaced: () => Promise.resolve([]),
      maxAttempts: 1,
      settleMs: 3_000,
      sleep,
    });
    expect(sleep).toHaveBeenCalledWith(3_000);
  });

  it('emits an event trail a caller can explain to a user', async () => {
    const events: string[] = [];
    await placeOrderSafely({
      place: () => Promise.resolve(fail('UPSTREAM_ERROR', true)),
      checkPlaced: () => Promise.resolve([{ orderId: 'landed' }]),
      sleep: noSleep,
      onEvent: (e) => events.push(e.kind),
    });
    expect(events).toEqual(['attempt', 'failed', 'verifying', 'landed-despite-error']);
  });
});

describe('extractOrderRefs', () => {
  it('reads the Food order-history shape', async () => {
    const { loadFixture } = await import('@bawarchi/swiggy-conformance');
    const { normalize } = await import('../src/normalize.js');
    const fixture = await loadFixture('food', 'get_food_orders');
    const result = normalize(fixture.result);
    if (!result.ok) throw new Error('expected success');

    const refs = extractOrderRefs(result.data);
    expect(refs.length).toBeGreaterThan(0);
    // Food keys status as `orderStatus`, not `status`.
    expect(refs[0]?.orderId).toBeTruthy();
    expect(refs[0]?.status).toBeTruthy();
  });

  it('reads the Instamart shape and survives a malformed payload', () => {
    expect(extractOrderRefs({ orders: [{ orderId: 'x', status: 'CONFIRMED' }] })).toEqual([
      { orderId: 'x', status: 'CONFIRMED' },
    ]);
    // Never throws — a parse failure here must not become an order failure.
    expect(extractOrderRefs(undefined)).toEqual([]);
    expect(extractOrderRefs({ orders: 'nope' })).toEqual([]);
    expect(extractOrderRefs({ orders: [{ noId: true }] })).toEqual([]);
  });
});
