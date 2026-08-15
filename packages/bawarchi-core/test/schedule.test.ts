import { describe, expect, it } from 'vitest';
import {
  EVERY_DAY_MASK,
  IST_OFFSET_MINUTES,
  WEEKDAYS_MASK,
  fitsSchedule,
  formatMinute,
  localDateKey,
  nextRunAfter,
  parseMinute,
} from '../src/schedule.js';

/**
 * The schedule arithmetic is the part of the trigger engine that has no obvious
 * right answer to eyeball, so it gets tested against hand-computed instants
 * rather than against itself.
 */

/** A local IST wall-clock time as an epoch millisecond value. */
function ist(iso: string): number {
  return Date.parse(`${iso}+05:30`);
}

describe('nextRunAfter', () => {
  it('fires later the same day when the slot has not passed', () => {
    // 2026-08-17 is a Monday.
    const now = ist('2026-08-17T06:00:00');
    const next = nextRunAfter({ runAtMinute: 8 * 60, weekdayMask: EVERY_DAY_MASK }, now);
    expect(next).toBe(ist('2026-08-17T08:00:00'));
  });

  it('rolls to tomorrow once the slot has passed', () => {
    const now = ist('2026-08-17T09:00:00');
    const next = nextRunAfter({ runAtMinute: 8 * 60, weekdayMask: EVERY_DAY_MASK }, now);
    expect(next).toBe(ist('2026-08-18T08:00:00'));
  });

  it('is strictly after, so a job that just ran does not re-arm on itself', () => {
    const slot = ist('2026-08-17T08:00:00');
    const next = nextRunAfter({ runAtMinute: 8 * 60, weekdayMask: EVERY_DAY_MASK }, slot);
    expect(next).toBe(ist('2026-08-18T08:00:00'));
  });

  it('skips the weekend for a weekday schedule', () => {
    // Friday afternoon, after the slot.
    const friday = ist('2026-08-21T13:00:00');
    const next = nextRunAfter({ runAtMinute: 12 * 60 + 15, weekdayMask: WEEKDAYS_MASK }, friday);
    expect(next).toBe(ist('2026-08-24T12:15:00')); // Monday
  });

  it('lands on Monday when asked from Saturday', () => {
    const saturday = ist('2026-08-22T10:00:00');
    const next = nextRunAfter({ runAtMinute: 12 * 60 + 15, weekdayMask: WEEKDAYS_MASK }, saturday);
    expect(next).toBe(ist('2026-08-24T12:15:00'));
  });

  it('handles a single-day-a-week schedule by rolling a full week', () => {
    const sundayMask = 1 << 0;
    const sunday = ist('2026-08-23T10:00:00');
    const next = nextRunAfter({ runAtMinute: 9 * 60, weekdayMask: sundayMask }, sunday);
    expect(next).toBe(ist('2026-08-30T09:00:00'));
  });

  it('crosses midnight UTC correctly for an early-morning IST slot', () => {
    // 05:00 IST is 23:30 UTC the previous day — the case a naive UTC-based
    // implementation gets wrong by a day.
    const now = ist('2026-08-17T04:00:00');
    const next = nextRunAfter({ runAtMinute: 5 * 60, weekdayMask: EVERY_DAY_MASK }, now);
    expect(next).toBe(ist('2026-08-17T05:00:00'));
    expect(new Date(next).toISOString()).toBe('2026-08-16T23:30:00.000Z');
  });

  it('refuses a schedule that could never fire', () => {
    expect(() => nextRunAfter({ runAtMinute: 600, weekdayMask: 0 }, Date.now())).toThrow(
      /never fire/,
    );
  });
});

describe('fitsSchedule', () => {
  it('knows a Saturday is not a weekday', () => {
    expect(fitsSchedule({ runAtMinute: 0, weekdayMask: WEEKDAYS_MASK }, ist('2026-08-22T12:00:00'))).toBe(
      false,
    );
    expect(fitsSchedule({ runAtMinute: 0, weekdayMask: WEEKDAYS_MASK }, ist('2026-08-21T12:00:00'))).toBe(
      true,
    );
  });
});

describe('minute formatting', () => {
  it('round-trips', () => {
    expect(formatMinute(735)).toBe('12:15');
    expect(parseMinute('12:15')).toBe(735);
    expect(parseMinute('08:00')).toBe(480);
    expect(parseMinute('8:00')).toBe(480);
  });

  it('rejects nonsense rather than coercing it', () => {
    expect(parseMinute('25:00')).toBeUndefined();
    expect(parseMinute('12:60')).toBeUndefined();
    expect(parseMinute('noon')).toBeUndefined();
    expect(parseMinute('1215')).toBeUndefined();
  });
});

describe('localDateKey', () => {
  it('uses the local day, not the UTC one', () => {
    // 00:30 IST on the 17th is still the 16th in UTC.
    expect(localDateKey(ist('2026-08-17T00:30:00'), IST_OFFSET_MINUTES)).toBe('2026-08-17');
  });
});
