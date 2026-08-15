import { z } from 'zod';
import { currentActor } from '../actor-scope.js';
import type { JobRow } from '../db/schema.js';
import { EVERY_DAY_MASK, WEEKDAYS_MASK, formatMinute, nextRunAfter, parseMinute } from '../schedule.js';
import type { LocalTool } from '../tools.js';
import { PANTRY_TRIGGER_KIND } from './pantry.js';
import { TIFFIN_TRIGGER_KIND } from './tiffin.js';

/**
 * Turning triggers on and off in conversation.
 *
 * "Check the groceries every morning at eight" is a sentence, not a settings
 * screen, and this is what makes it one. The same actor-scope rule as the
 * pantry tools applies: the household comes from scope, never from an argument.
 *
 * The delivery address gets a tool here too, because every trigger needs one
 * and nothing else in the product ever sets it. An address id is opaque and
 * comes from `get_addresses` — this stores which of the household's existing
 * addresses proactive orders should go to, and never an address itself.
 */

export interface ScheduleStore {
  putJob(job: {
    id: string;
    userId: string;
    kind: string;
    runAtMinute: number;
    weekdayMask: number;
    nextRunAt: number;
    enabled?: boolean;
    config?: unknown;
  }): void;
  jobsFor(userId: string): JobRow[];
  job(id: string): JobRow | undefined;
  setJobEnabled(id: string, enabled: boolean): void;
  setDefaultAddress(id: string, addressId: string): void;
  user(id: string): { defaultAddressId: string | null } | undefined;
}

const KINDS = [PANTRY_TRIGGER_KIND, TIFFIN_TRIGGER_KIND] as const;

const setSchema = z.object({
  kind: z.enum(KINDS),
  time: z.string(),
  days: z.enum(['weekdays', 'daily']).optional(),
  capRupees: z.number().int().positive().max(100_000).optional(),
  enabled: z.boolean().optional(),
});

const addressSchema = z.object({ addressId: z.string().min(1).max(120) });

/** One job per kind per household — a second grocery check is never wanted. */
function jobId(userId: string, kind: string): string {
  return `${userId.slice(0, 12)}:${kind}`;
}

export function scheduleTools(store: ScheduleStore, now: () => number = Date.now): LocalTool[] {
  const actor = (): string => {
    const userId = currentActor();
    if (!userId) throw new Error('schedule tools called with no actor in scope');
    return userId;
  };

  return [
    {
      definition: {
        name: 'trigger_list',
        description:
          'Show which scheduled routines the household has — the daily pantry check and ' +
          'the weekday tiffin suggestion — with their times and whether each is on.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
      },
      run: () => {
        const userId = actor();
        const rows = store.jobsFor(userId);
        const address = store.user(userId)?.defaultAddressId;
        const header = address
          ? `Proactive orders deliver to addressId ${address}.`
          : 'No delivery address is set for proactive orders — routines will not fire until one is. Use get_addresses, then address_remember.';
        if (rows.length === 0) return `${header}\nNo routines are set up.`;
        return [header, ...rows.map(describeJob)].join('\n');
      },
    },

    {
      definition: {
        name: 'trigger_set',
        description:
          'Create or update a scheduled routine. "pantry_check" looks at the pantry and ' +
          'proposes an Instamart restock; "tiffin" suggests lunch. Setting one that ' +
          'already exists replaces its schedule rather than adding a second.',
        input_schema: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: [...KINDS], description: 'Which routine.' },
            time: { type: 'string', description: 'Local 24-hour time, e.g. "08:00" or "12:15".' },
            days: {
              type: 'string',
              enum: ['weekdays', 'daily'],
              description: 'Defaults to daily for pantry_check and weekdays for tiffin.',
            },
            capRupees: { type: 'number', description: 'Optional spend cap in whole rupees.' },
            enabled: { type: 'boolean', description: 'Defaults to true.' },
          },
          required: ['kind', 'time'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = setSchema.safeParse(raw);
        if (!parsed.success) {
          return `Rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`;
        }
        const runAtMinute = parseMinute(parsed.data.time);
        if (runAtMinute === undefined) {
          return 'Rejected: time must look like "08:00" on a 24-hour clock.';
        }

        const userId = actor();
        const kind = parsed.data.kind;
        const days =
          parsed.data.days ?? (kind === TIFFIN_TRIGGER_KIND ? 'weekdays' : 'daily');
        const weekdayMask = days === 'weekdays' ? WEEKDAYS_MASK : EVERY_DAY_MASK;
        const enabled = parsed.data.enabled ?? true;

        // Carry the existing config forward, so setting a new time does not
        // reset the tiffin rotation to the top of the list.
        const existing = store.job(jobId(userId, kind));
        const previous: Record<string, unknown> = existing?.configJson
          ? (JSON.parse(existing.configJson) as Record<string, unknown>)
          : {};
        const config = {
          ...previous,
          ...(parsed.data.capRupees !== undefined
            ? { capPaise: parsed.data.capRupees * 100 }
            : {}),
        };

        store.putJob({
          id: jobId(userId, kind),
          userId,
          kind,
          runAtMinute,
          weekdayMask,
          nextRunAt: nextRunAfter({ runAtMinute, weekdayMask }, now()),
          enabled,
          config,
        });

        const when = `${days === 'weekdays' ? 'weekdays' : 'every day'} at ${formatMinute(runAtMinute)}`;
        return enabled
          ? `Set: ${kind} runs ${when}.`
          : `Saved: ${kind} would run ${when}, but it is switched off.`;
      },
    },

    {
      definition: {
        name: 'trigger_disable',
        description: 'Switch off a scheduled routine without losing its settings.',
        input_schema: {
          type: 'object',
          properties: { kind: { type: 'string', enum: [...KINDS] } },
          required: ['kind'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = z.object({ kind: z.enum(KINDS) }).safeParse(raw);
        if (!parsed.success) return 'Rejected: kind must be pantry_check or tiffin.';
        const userId = actor();
        const id = jobId(userId, parsed.data.kind);
        if (!store.job(id)) return `${parsed.data.kind} is not set up.`;
        store.setJobEnabled(id, false);
        return `Switched off ${parsed.data.kind}.`;
      },
    },

    {
      definition: {
        name: 'address_remember',
        description:
          'Record which of the household\'s Swiggy addresses proactive orders should ' +
          'deliver to. Call get_addresses first and use an id from it — scheduled ' +
          'routines cannot run until this is set.',
        input_schema: {
          type: 'object',
          properties: {
            addressId: { type: 'string', description: 'An id from get_addresses. Never invent one.' },
          },
          required: ['addressId'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = addressSchema.safeParse(raw);
        if (!parsed.success) return 'Rejected: addressId is required.';
        store.setDefaultAddress(actor(), parsed.data.addressId);
        return `Proactive orders will deliver to addressId ${parsed.data.addressId}.`;
      },
    },
  ];
}

function describeJob(job: JobRow): string {
  const days = job.weekdayMask === WEEKDAYS_MASK ? 'weekdays' : 'every day';
  const state = job.enabled === 1 ? 'on' : 'off';
  const last = job.lastOutcome ? ` Last run: ${job.lastOutcome}.` : '';
  return `- ${job.kind}: ${days} at ${formatMinute(job.runAtMinute)} (${state}).${last}`;
}
