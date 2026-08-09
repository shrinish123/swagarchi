/**
 * Injectable clock. Cart TTLs and payment state machines are time-driven; tests
 * must be able to advance time without sleeping, so nothing in this package
 * calls `Date.now()` directly.
 */
export interface Clock {
  now(): number;
}

export function systemClock(): Clock {
  return { now: () => Date.now() };
}

export interface ManualClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

/** Default epoch is fixed so seeded snapshots are stable across runs. */
export const DEFAULT_EPOCH_MS = Date.parse('2026-04-17T10:00:00.000Z');

export function manualClock(startMs: number = DEFAULT_EPOCH_MS): ManualClock {
  let t = startMs;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    set: (ms) => {
      t = ms;
    },
  };
}
