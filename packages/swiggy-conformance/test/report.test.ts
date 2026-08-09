import { describe, expect, it } from 'vitest';
import { countHighSeverity, isInconclusive, renderReport } from '../src/report.js';
import type { ConformanceReport } from '../src/runner.js';
import { shapeOf } from '../src/shape.js';

function report(partial: Partial<ConformanceReport> = {}): ConformanceReport {
  return {
    ranAt: '2026-08-09T00:00:00.000Z',
    tokenScope: 'mcp:tools',
    toolListDiff: [],
    outcomes: [],
    ...partial,
  };
}

describe('reporting', () => {
  it('calls a run with no completed probes INCONCLUSIVE, not clean', () => {
    // The failure mode this guards: a stale token means every probe errors, the
    // difference count is legitimately zero, and the run looks like a pass.
    const r = report({
      outcomes: [
        {
          probe: 'food/get_addresses',
          tool: 'get_addresses',
          domain: 'food',
          status: 'transport-error',
          detail: 'invalid_token',
          findings: [],
        },
      ],
    });

    expect(isInconclusive(r)).toBe(true);
    expect(countHighSeverity(r)).toBe(0);

    const rendered = renderReport(r);
    expect(rendered).toContain('INCONCLUSIVE');
    expect(rendered).not.toContain('fair stand-in');
    // And it should point at the likely cause.
    expect(rendered).toContain('login');
  });

  it('reports a clean bill only when probes actually compared', () => {
    const r = report({
      outcomes: [
        {
          probe: 'food/get_addresses',
          tool: 'get_addresses',
          domain: 'food',
          status: 'compared',
          liveShape: shapeOf({ success: true, data: [] }),
          mockShape: shapeOf({ success: true, data: [] }),
          liveSuccess: true,
          mockSuccess: true,
          findings: [],
        },
      ],
    });

    expect(isInconclusive(r)).toBe(false);
    expect(renderReport(r)).toContain('No high-severity divergence');
  });

  it('surfaces an envelope success mismatch prominently', () => {
    const r = report({
      outcomes: [
        {
          probe: 'food/get_payment_options',
          tool: 'get_payment_options',
          domain: 'food',
          status: 'compared',
          liveSuccess: true,
          mockSuccess: false,
          liveShape: shapeOf({ success: true }),
          mockShape: shapeOf({ success: false }),
          findings: [],
        },
      ],
    });
    expect(renderReport(r)).toContain('envelope success differs');
  });

  it('shows the live error text verbatim — the classifier is built on it', () => {
    const r = report({
      outcomes: [
        {
          probe: 'food/get_food_cart',
          tool: 'get_food_cart',
          domain: 'food',
          status: 'compared',
          liveSuccess: false,
          liveErrorMessage: 'Cart is empty',
          mockErrorMessage: 'Your cart has expired. Please add items again.',
          findings: [],
        },
      ],
    });
    const rendered = renderReport(r);
    expect(rendered).toContain('Cart is empty');
    // A differing mock message is shown too, so we can align our fault text.
    expect(rendered).toContain('Your cart has expired');
  });

  it('flags a tool the mock invents that production does not expose', () => {
    const r = report({
      toolListDiff: [{ domain: 'food', liveOnly: ['new_tool'], mockOnly: ['imaginary'], shared: 17 }],
    });
    const rendered = renderReport(r);
    expect(rendered).toContain('does not exist live');
    expect(rendered).toContain('imaginary');
  });
});
