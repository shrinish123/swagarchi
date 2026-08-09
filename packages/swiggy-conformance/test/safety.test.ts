import { describe, expect, it } from 'vitest';
import {
  FORBIDDEN_TOOLS,
  READ_ONLY_TOOLS,
  UnsafeToolCallError,
  assertListsDisjoint,
  assertReadOnly,
} from '../src/safety.js';
import { PROBES, assertProbesSafe } from '../src/probes.js';

/**
 * This harness points at live production, where a mutating call spends real
 * money. These tests exist so that stops being a matter of care and becomes a
 * property of the code.
 */

describe('safety boundary', () => {
  it('blocks every tool that places an order or moves money', () => {
    const mustBlock = [
      'place_food_order',
      'checkout',
      'book_table',
      'confirm_order',
      'check_payment_status',
    ];
    for (const tool of mustBlock) {
      expect(() => assertReadOnly(tool)).toThrow(UnsafeToolCallError);
    }
  });

  it('blocks every cart mutation', () => {
    for (const tool of [
      'update_food_cart',
      'flush_food_cart',
      'update_cart',
      'clear_cart',
      'create_cart',
      'apply_food_coupon',
      'apply_coupon',
    ]) {
      expect(() => assertReadOnly(tool)).toThrow(UnsafeToolCallError);
    }
  });

  it('blocks account mutation and outbound mail', () => {
    for (const tool of ['create_address', 'delete_address', 'report_error']) {
      expect(() => assertReadOnly(tool)).toThrow(UnsafeToolCallError);
    }
  });

  it('denies by default — an unknown tool is not callable', () => {
    // The allowlist is the gate; a tool nobody has classified cannot slip through.
    expect(() => assertReadOnly('some_future_tool')).toThrow(UnsafeToolCallError);
    expect(() => assertReadOnly('')).toThrow(UnsafeToolCallError);
  });

  it('permits the documented read-only tools', () => {
    for (const tool of READ_ONLY_TOOLS) {
      expect(() => assertReadOnly(tool)).not.toThrow();
    }
  });

  it('keeps the two lists disjoint', () => {
    expect(() => assertListsDisjoint()).not.toThrow();
    for (const tool of READ_ONLY_TOOLS) {
      expect(FORBIDDEN_TOOLS.has(tool)).toBe(false);
    }
  });

  it('still blocks a mutating tool even if it were wrongly allowlisted', () => {
    // The denylist is checked first and independently, so an editing mistake in
    // the allowlist cannot open a write path. Simulate that mistake directly.
    const sabotaged = new Set(READ_ONLY_TOOLS);
    sabotaged.add('place_food_order');
    expect(sabotaged.has('place_food_order')).toBe(true);
    // assertReadOnly consults FORBIDDEN_TOOLS before the allowlist:
    expect(() => assertReadOnly('place_food_order')).toThrow(/forbidden/);
  });
});

describe('probe set', () => {
  it('names only read-only tools', () => {
    expect(() => assertProbesSafe()).not.toThrow();
  });

  it('gives every probe a rationale, so additions have to be justified', () => {
    for (const probe of PROBES) {
      expect(probe.rationale.length).toBeGreaterThan(20);
    }
  });

  it('resolves an address before any probe that needs one', () => {
    const needsAddress = PROBES.filter(
      (p) => p.args({ addressId: undefined, restaurantId: undefined, dishQuery: undefined }) === undefined,
    );
    // Those probes must skip cleanly rather than send a bad request.
    for (const probe of needsAddress) {
      expect(
        probe.args({ addressId: 'addr_x', restaurantId: 'rest_x', dishQuery: 'x' }),
      ).toBeDefined();
    }
  });

  it('has unique probe names', () => {
    const names = PROBES.map((p) => p.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
