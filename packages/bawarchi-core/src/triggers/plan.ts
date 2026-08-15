import type { JobRow, PantryItemRow, OrderRow } from '../db/schema.js';

/**
 * What a trigger decides before the model is involved.
 *
 * Every trigger answers the same two questions: is there anything to do right
 * now, and if so what should the agent be told to build. Both are ordinary
 * code. The model is handed a brief and the same tool surface it has in chat —
 * it is not asked to decide whether the household needs groceries, because that
 * is a question about rows in a table and a model would be guessing at it.
 *
 * A trigger that returns `skip` costs one database read and no tokens, which
 * matters when the pantry check runs every morning and most mornings the
 * answer is "nothing is low".
 */

export type TriggerPlan =
  /** Nothing to do. Recorded as the run's outcome; no message is sent. */
  | { kind: 'skip'; reason: string }
  | {
      kind: 'propose';
      /** The instruction handed to the agent, in place of a user message. */
      brief: string;
      /**
       * One short line for the out-of-window nudge, which becomes a template
       * parameter. Must read sensibly with no further context — the household
       * may see it hours later.
       */
      nudge: string;
    };

export interface TriggerContext {
  job: JobRow;
  userId: string;
  now: number;
  pantry: PantryItemRow[];
  lowStock: PantryItemRow[];
  recentOrders: OrderRow[];
  /** The household's chosen delivery address, when they have set one. */
  defaultAddressId: string | undefined;
}

export interface TriggerHandler {
  kind: string;
  plan(context: TriggerContext): TriggerPlan;
}

/** Config stored on the job row, parsed defensively — it is user-editable. */
export function jobConfig(job: JobRow): Record<string, unknown> {
  if (!job.configJson) return {};
  try {
    const parsed: unknown = JSON.parse(job.configJson);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Tenths back to a readable quantity: 5 → "0.5", 20 → "2". */
export function formatTenths(tenths: number): string {
  const whole = Math.floor(tenths / 10);
  const rest = tenths % 10;
  return rest === 0 ? String(whole) : `${whole}.${rest}`;
}
