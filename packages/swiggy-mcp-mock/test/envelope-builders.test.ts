import { describe, expect, it } from 'vitest';
import { fail, failWithReport, ok, okAsOrder, okAtRoot } from '../src/envelope.js';

/**
 * Unit-level checks on the envelope builders. The Dineout-shaped ones are
 * covered here because the Dineout tools that emit them are not implemented
 * yet — the README claims the quirks are *modelled*, and this is what backs
 * that claim.
 */

describe('ok / fail', () => {
  it('omits message entirely when none is given', () => {
    const envelope = ok({ a: 1 });
    expect('message' in envelope).toBe(false);
  });

  it('omits the diagnostic pair unless Swiggy captured a bundle', () => {
    const envelope = fail('nope');
    expect('reportLink' in envelope.error).toBe(false);
    expect('reportHint' in envelope.error).toBe(false);
  });

  it('populates the diagnostic pair via failWithReport', () => {
    const envelope = failWithReport('nope', 'rep_123');
    expect(envelope.error.reportLink).toContain('rep_123');
    expect(envelope.error.reportHint).toBeTruthy();
  });

  it('carries hint and data alongside error when asked', () => {
    const envelope = fail('checkout failed', {
      hint: 'Try again',
      data: { recentOrders: [{ orderId: '1' }] },
    });
    expect(envelope.hint).toBe('Try again');
    expect(envelope.data).toEqual({ recentOrders: [{ orderId: '1' }] });
    // error.message stays the guaranteed field regardless.
    expect(envelope.error.message).toBe('checkout failed');
  });
});

describe('Dineout envelope shapes', () => {
  it('okAtRoot puts the payload at the root with no data wrapper', () => {
    // get_available_slots — a client that unwraps `data` unconditionally
    // gets undefined here.
    const envelope = okAtRoot({ slots: [{ slotId: 4242 }], restaurantId: 'rest_42' });
    expect(envelope.success).toBe(true);
    expect('data' in envelope).toBe(false);
    expect(envelope.slots).toHaveLength(1);
    expect(envelope.restaurantId).toBe('rest_42');
  });

  it('okAsOrder keys the payload on order, not data', () => {
    // get_booking_status.
    const envelope = okAsOrder({ orderId: '241', status: 'CONFIRMED' });
    expect(envelope.success).toBe(true);
    expect('data' in envelope).toBe(false);
    expect(envelope.order.status).toBe('CONFIRMED');
  });

  it('still omits message when not supplied, on both shapes', () => {
    expect('message' in okAtRoot({ slots: [] })).toBe(false);
    expect('message' in okAsOrder({ orderId: '1' })).toBe(false);
  });
});
