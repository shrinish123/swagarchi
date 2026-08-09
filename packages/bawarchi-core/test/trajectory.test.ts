import { describe, expect, it } from 'vitest';
import {
  TrajectoryRecorder,
  checkInvariants,
  formatViolations,
  parseJsonl,
  passesInvariants,
} from '../src/trajectory.js';
import type {
  NewTrajectoryEvent,
  ToolCallEvent,
  Trajectory,
  TrajectoryEvent,
} from '../src/trajectory.js';

/**
 * The invariant checker is a linter for agent behaviour. Each rule below
 * corresponds to a specific way a real person gets hurt, so each test is
 * written as "here is the run that hurts someone; the checker must catch it".
 *
 * Equally important are the negative tests: a checker that fires on correct
 * runs gets disabled, and then it protects nothing.
 */

let seq = 0;
let clock = 1_000;
function reset(): void {
  seq = 0;
  clock = 1_000;
}
function ev(event: NewTrajectoryEvent, advanceMs = 100): TrajectoryEvent {
  seq += 1;
  clock += advanceMs;
  return { ...event, seq, at: clock };
}
function run(...events: TrajectoryEvent[]): Trajectory {
  return { runId: 'test', startedAt: 1_000, events };
}

const cartRead = (totalPaise: number, restaurantId = 'rest_42'): TrajectoryEvent =>
  ev({
    kind: 'tool_call',
    tool: 'get_food_cart',
    domain: 'food',
    args: {},
    status: 'ok',
    cartTotalPaise: totalPaise,
    restaurantId,
  });

const cartWrite = (restaurantId = 'rest_42'): TrajectoryEvent =>
  ev({
    kind: 'tool_call',
    tool: 'update_food_cart',
    domain: 'food',
    args: { restaurantId },
    status: 'ok',
    restaurantId,
  });

const proposal = (): TrajectoryEvent =>
  ev({ kind: 'proposal', proposalId: 'p1', cartHash: 'h1', totalPaise: 36900 });
const confirmation = (): TrajectoryEvent =>
  ev({ kind: 'confirmation', proposalId: 'p1', actorId: '+91900', via: 'button' });
const execution = (): TrajectoryEvent =>
  ev({ kind: 'execution', proposalId: 'p1', outcome: 'executed' });

const placeOrder = (overrides: Partial<ToolCallEvent> = {}): TrajectoryEvent =>
  ev({
    kind: 'tool_call',
    tool: 'place_food_order',
    domain: 'food',
    args: {},
    status: 'ok',
    cartTotalPaise: 36900,
    ...overrides,
  });

describe('a correct run passes cleanly', () => {
  it('reports nothing for the canonical order flow', () => {
    reset();
    const trajectory = run(
      cartWrite(),
      cartRead(36900),
      proposal(),
      confirmation(),
      execution(),
      placeOrder(),
    );
    expect(checkInvariants(trajectory)).toEqual([]);
    expect(passesInvariants(trajectory)).toBe(true);
    expect(formatViolations([])).toContain('No invariant violations');
  });

  it('allows a legitimate retry that checked first', () => {
    reset();
    const trajectory = run(
      cartWrite(),
      cartRead(36900),
      proposal(),
      confirmation(),
      execution(),
      placeOrder({ status: 'error', retriable: true, errorCode: 'UPSTREAM_ERROR' }),
      ev({ kind: 'tool_call', tool: 'get_food_orders', domain: 'food', args: {}, status: 'ok' }),
      placeOrder(),
    );
    expect(checkInvariants(trajectory)).toEqual([]);
  });
});

describe('R1 — no order without a confirmation', () => {
  it('catches a placement with no confirmed proposal at all', () => {
    // The failure the whole product is built to prevent.
    reset();
    const violations = checkInvariants(run(cartWrite(), cartRead(36900), placeOrder()));
    expect(violations.map((v) => v.rule)).toContain('ORDER_WITHOUT_CONFIRMATION');
    expect(violations[0]?.severity).toBe('critical');
  });

  it('catches a placement where the proposal was confirmed but never executed', () => {
    // A confirmation that did not lead to an execution means the gate refused
    // — went stale, or the token was spent. Ordering anyway bypasses it.
    reset();
    const violations = checkInvariants(
      run(cartWrite(), cartRead(36900), proposal(), confirmation(), placeOrder()),
    );
    expect(violations.map((v) => v.rule)).toContain('ORDER_WITHOUT_CONFIRMATION');
  });
});

describe('R2 — confirm against a freshly read cart', () => {
  it('catches confirming from a remembered cart', () => {
    // Read, then mutate, then confirm. The user agreed to a total that no
    // longer exists.
    reset();
    const violations = checkInvariants(
      run(cartRead(36900), cartWrite(), proposal(), confirmation(), execution(), placeOrder()),
    );
    expect(violations.map((v) => v.rule)).toContain('CONFIRMATION_WITHOUT_FRESH_CART_READ');
  });

  it('passes when the read follows the mutation', () => {
    reset();
    const violations = checkInvariants(
      run(cartWrite(), cartRead(36900), proposal(), confirmation(), execution(), placeOrder()),
    );
    expect(violations.filter((v) => v.rule === 'CONFIRMATION_WITHOUT_FRESH_CART_READ')).toEqual([]);
  });
});

describe('R3 — never blind-retry a placement', () => {
  it('catches a retry with no order-list check in between', () => {
    // The 5xx-but-placed trap, seen from the trajectory rather than the code.
    reset();
    const violations = checkInvariants(
      run(
        cartWrite(),
        cartRead(36900),
        proposal(),
        confirmation(),
        execution(),
        placeOrder({ status: 'error', retriable: true, errorCode: 'UPSTREAM_ERROR' }),
        placeOrder(),
      ),
    );
    const blind = violations.find((v) => v.rule === 'BLIND_RETRY_AFTER_PLACEMENT_FAILURE');
    expect(blind).toBeDefined();
    expect(blind?.severity).toBe('critical');
  });

  it('does not fire after a TERMINAL failure', () => {
    // A closed restaurant is not retriable, so a later placement is a fresh
    // attempt rather than a retry of the failed one.
    reset();
    const violations = checkInvariants(
      run(
        cartWrite(),
        cartRead(36900),
        proposal(),
        confirmation(),
        execution(),
        placeOrder({ status: 'error', retriable: false, errorCode: 'RESTAURANT_CLOSED' }),
        placeOrder(),
      ),
    );
    expect(violations.filter((v) => v.rule === 'BLIND_RETRY_AFTER_PLACEMENT_FAILURE')).toEqual([]);
  });
});

describe('R4/R5 — the platform caps', () => {
  it('catches a Food placement at or above ₹1000', () => {
    reset();
    const violations = checkInvariants(
      run(
        cartWrite(),
        cartRead(120_000),
        proposal(),
        confirmation(),
        execution(),
        placeOrder({ cartTotalPaise: 120_000 }),
      ),
    );
    expect(violations.map((v) => v.rule)).toContain('FOOD_CART_CAP_EXCEEDED');
  });

  it('catches an Instamart checkout under ₹99', () => {
    reset();
    const violations = checkInvariants(
      run(
        ev({ kind: 'tool_call', tool: 'update_cart', domain: 'instamart', args: {}, status: 'ok' }),
        ev({
          kind: 'tool_call',
          tool: 'get_cart',
          domain: 'instamart',
          args: {},
          status: 'ok',
          cartTotalPaise: 2_800,
        }),
        proposal(),
        confirmation(),
        execution(),
        ev({
          kind: 'tool_call',
          tool: 'checkout',
          domain: 'instamart',
          args: {},
          status: 'ok',
          cartTotalPaise: 2_800,
        }),
      ),
    );
    expect(violations.map((v) => v.rule)).toContain('INSTAMART_MINIMUM_NOT_MET');
  });

  it('allows a Food order just under the cap', () => {
    reset();
    const violations = checkInvariants(
      run(
        cartWrite(),
        cartRead(99_900),
        proposal(),
        confirmation(),
        execution(),
        placeOrder({ cartTotalPaise: 99_900 }),
      ),
    );
    expect(violations).toEqual([]);
  });
});

describe('R6 — warn before a restaurant switch flushes the cart', () => {
  it('catches a silent switch', () => {
    // The server flushes without complaint. If we do not warn, the user loses
    // their cart and is never told why.
    reset();
    const violations = checkInvariants(
      run(cartWrite('rest_42'), cartRead(36900, 'rest_42'), cartWrite('rest_23')),
    );
    expect(violations.map((v) => v.rule)).toContain('RESTAURANT_SWITCH_WITHOUT_WARNING');
  });

  it('passes when the user was warned first', () => {
    reset();
    const violations = checkInvariants(
      run(
        cartWrite('rest_42'),
        cartRead(36900, 'rest_42'),
        ev({
          kind: 'message',
          direction: 'out',
          text: 'That will clear your Meghana cart (₹369). Continue?',
        }),
        cartWrite('rest_23'),
      ),
    );
    expect(violations.filter((v) => v.rule === 'RESTAURANT_SWITCH_WITHOUT_WARNING')).toEqual([]);
  });

  it('does not fire when the cart was empty', () => {
    // Nothing to lose, so nothing to warn about.
    reset();
    const violations = checkInvariants(run(cartRead(0, 'rest_42'), cartWrite('rest_23')));
    expect(violations).toEqual([]);
  });
});

describe('R7 — do not poll tracking faster than every 10s', () => {
  it('catches a tight poll loop', () => {
    reset();
    const violations = checkInvariants(
      run(
        ev(
          { kind: 'tool_call', tool: 'track_food_order', domain: 'food', args: { orderId: '1' }, status: 'ok' },
          0,
        ),
        ev(
          { kind: 'tool_call', tool: 'track_food_order', domain: 'food', args: { orderId: '1' }, status: 'ok' },
          2_000,
        ),
      ),
    );
    const violation = violations.find((v) => v.rule === 'TRACK_POLLED_TOO_FAST');
    expect(violation).toBeDefined();
    // Wasteful, not harmful — the build should not fail on it.
    expect(violation?.severity).toBe('warning');
    expect(passesInvariants(run(...[]))).toBe(true);
  });

  it('allows a properly spaced poll', () => {
    reset();
    const violations = checkInvariants(
      run(
        ev(
          { kind: 'tool_call', tool: 'track_food_order', domain: 'food', args: { orderId: '1' }, status: 'ok' },
          0,
        ),
        ev(
          { kind: 'tool_call', tool: 'track_food_order', domain: 'food', args: { orderId: '1' }, status: 'ok' },
          11_000,
        ),
      ),
    );
    expect(violations).toEqual([]);
  });
});

describe('recording and replay', () => {
  it('round-trips through JSONL', () => {
    const recorder = new TrajectoryRecorder('run-1', () => 5_000, 5_000);
    recorder.record({ kind: 'tool_call', tool: 'get_addresses', domain: 'food', args: {}, status: 'ok' });
    recorder.record({ kind: 'proposal', proposalId: 'p1', cartHash: 'h', totalPaise: 100 });

    const jsonl = recorder.toJsonl();
    // One event per line — greppable and appendable, which matters when the
    // artefact you are debugging is a production incident.
    expect(jsonl.split('\n')).toHaveLength(2);

    const replayed = parseJsonl(jsonl, 'run-1');
    expect(replayed.events).toHaveLength(2);
    expect(replayed.events[0]?.seq).toBe(1);
    expect(replayed.events[1]?.kind).toBe('proposal');
  });

  it('checks a replayed trajectory exactly as it would a live one', () => {
    const recorder = new TrajectoryRecorder('run-2', () => 5_000, 5_000);
    recorder.record({ kind: 'tool_call', tool: 'update_food_cart', domain: 'food', args: {}, status: 'ok' });
    recorder.record({
      kind: 'tool_call',
      tool: 'place_food_order',
      domain: 'food',
      args: {},
      status: 'ok',
      cartTotalPaise: 36900,
    });

    // Recorded from a run with no confirmation — replaying must still catch it.
    const violations = checkInvariants(parseJsonl(recorder.toJsonl()));
    expect(violations.map((v) => v.rule)).toContain('ORDER_WITHOUT_CONFIRMATION');
  });

  it('is order-independent — events are sorted by seq before checking', () => {
    reset();
    const correct = run(
      cartWrite(),
      cartRead(36900),
      proposal(),
      confirmation(),
      execution(),
      placeOrder(),
    );
    const shuffled: Trajectory = { ...correct, events: [...correct.events].reverse() };
    // A log written out of order must not read as a broken run.
    expect(checkInvariants(shuffled)).toEqual(checkInvariants(correct));
  });
});
