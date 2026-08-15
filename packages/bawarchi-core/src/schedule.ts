/**
 * When a trigger next fires.
 *
 * Pure arithmetic over a wall-clock minute and a weekday mask, kept apart from
 * the store and the engine so the awkward cases — a job due today but already
 * past, a Friday job rolling to Monday, the DST question — are testable without
 * a database or a clock.
 *
 * India has no DST, and the product is India-only (the MCP servers are), so
 * "local time" here is a fixed UTC+5:30 offset. That is stated rather than
 * assumed: the moment a second timezone appears this file needs a real
 * timezone library, and the constant below is where that shows up.
 */

/** Asia/Kolkata, in minutes. Fixed — India does not observe DST. */
export const IST_OFFSET_MINUTES = 330;

const MINUTES_PER_DAY = 24 * 60;
const MS_PER_MINUTE = 60_000;

/** Weekdays, Monday to Friday. Sunday is bit 0. */
export const WEEKDAYS_MASK = 0b0111110;
export const EVERY_DAY_MASK = 0b1111111;

export interface Schedule {
  /** Minutes past local midnight. 12:15 is 735. */
  runAtMinute: number;
  /** Bitmask of days this may fire on, Sunday = bit 0. */
  weekdayMask: number;
  /** Minutes east of UTC. Defaults to IST. */
  offsetMinutes?: number;
}

/** Local-time parts of an instant, under a fixed offset. */
function localParts(at: number, offsetMinutes: number): { dayIndex: number; minuteOfDay: number } {
  const shifted = Math.floor(at / MS_PER_MINUTE) + offsetMinutes;
  // 1970-01-01 was a Thursday, so day 0 of the epoch is weekday 4.
  const dayNumber = Math.floor(shifted / MINUTES_PER_DAY);
  const minuteOfDay = shifted - dayNumber * MINUTES_PER_DAY;
  const dayIndex = (((dayNumber + 4) % 7) + 7) % 7;
  return { dayIndex, minuteOfDay };
}

/** The instant at `minuteOfDay`, `daysAhead` days after the local day of `at`. */
function instantFor(
  at: number,
  offsetMinutes: number,
  daysAhead: number,
  minuteOfDay: number,
): number {
  const shifted = Math.floor(at / MS_PER_MINUTE) + offsetMinutes;
  const dayNumber = Math.floor(shifted / MINUTES_PER_DAY);
  const localMinute = (dayNumber + daysAhead) * MINUTES_PER_DAY + minuteOfDay;
  return (localMinute - offsetMinutes) * MS_PER_MINUTE;
}

/**
 * The first firing strictly after `after`.
 *
 * Strictly after, not at-or-after, so that computing the next run from the time
 * a job just ran cannot return that same instant and spin.
 */
export function nextRunAfter(schedule: Schedule, after: number): number {
  const offset = schedule.offsetMinutes ?? IST_OFFSET_MINUTES;
  const mask = schedule.weekdayMask & EVERY_DAY_MASK;
  if (mask === 0) {
    throw new Error('A schedule with no enabled weekdays would never fire.');
  }

  const { dayIndex, minuteOfDay } = localParts(after, offset);

  // Today counts only if the slot has not already passed. Eight candidates,
  // not seven: a daily job checked after its slot must be able to land on the
  // same weekday next week.
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    if (ahead === 0 && schedule.runAtMinute <= minuteOfDay) continue;
    const candidate = (dayIndex + ahead) % 7;
    if ((mask & (1 << candidate)) === 0) continue;
    return instantFor(after, offset, ahead, schedule.runAtMinute);
  }

  // Unreachable: a non-zero mask always matches within eight days.
  throw new Error(`No firing found for mask ${mask}`);
}

/** Whether `at` falls on a weekday this schedule is allowed to fire on. */
export function fitsSchedule(schedule: Schedule, at: number): boolean {
  const offset = schedule.offsetMinutes ?? IST_OFFSET_MINUTES;
  const { dayIndex } = localParts(at, offset);
  return (schedule.weekdayMask & (1 << dayIndex)) !== 0;
}

/** `735` → `"12:15"`. For confirmation copy and the job list. */
export function formatMinute(runAtMinute: number): string {
  const hours = Math.floor(runAtMinute / 60) % 24;
  const minutes = runAtMinute % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** `"12:15"` → `735`. Returns undefined on anything unparseable. */
export function parseMinute(text: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return undefined;
  return hours * 60 + minutes;
}

/** Local date as `YYYY-MM-DD`, for "has this already run today" checks. */
export function localDateKey(at: number, offsetMinutes = IST_OFFSET_MINUTES): string {
  const shifted = new Date(at + offsetMinutes * MS_PER_MINUTE);
  return shifted.toISOString().slice(0, 10);
}
