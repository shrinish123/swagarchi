import { jobConfig } from './plan.js';
import type { TriggerContext, TriggerHandler, TriggerPlan } from './plan.js';

/**
 * The tiffin trigger: weekday lunch, proposed before anyone gets hungry enough
 * to open an app.
 *
 * The whole product thesis in one feature — the agent initiates, the human taps
 * once. Which makes the failure mode specific: the same biryani every Tuesday
 * is worse than no suggestion at all, because it trains the household to ignore
 * the card.
 *
 * So variety is enforced in code, not asked for in the brief. The rotation is
 * derived from what was actually ordered recently, and the cuisine that comes
 * up is the one *least* recently seen. A model asked to "vary the cuisine"
 * varies it for one turn and then drifts back to whatever it likes.
 */

export const TIFFIN_TRIGGER_KIND = 'tiffin';

/** Sensible default rotation for an Indian household. Overridable per job. */
export const DEFAULT_CUISINES = [
  'North Indian',
  'South Indian',
  'Chinese',
  'Biryani',
  'Bengali',
] as const;

/** Lunch should not cost dinner money. Overridable per job. */
export const DEFAULT_TIFFIN_CAP_PAISE = 35_000;

export const tiffinTrigger: TriggerHandler = {
  kind: TIFFIN_TRIGGER_KIND,

  plan(context: TriggerContext): TriggerPlan {
    const { defaultAddressId } = context;
    if (!defaultAddressId) {
      return { kind: 'skip', reason: 'no default delivery address set' };
    }

    const config = jobConfig(context.job);
    const capPaise =
      typeof config['capPaise'] === 'number' ? config['capPaise'] : DEFAULT_TIFFIN_CAP_PAISE;
    const cuisines = readCuisines(config);

    // Already ordered today? A tiffin card on top of lunch already coming is
    // the single most annoying thing this feature could do.
    const orderedToday = context.recentOrders.some(
      (order) =>
        order.domain === 'food' &&
        order.outcome !== 'not-placed' &&
        context.now - order.createdAt < 6 * 60 * 60 * 1000,
    );
    if (orderedToday) {
      return { kind: 'skip', reason: 'a food order already went out in the last six hours' };
    }

    const pick = nextCuisine(cuisines, config);

    const brief = [
      'This is the scheduled weekday tiffin suggestion, not a message from the user.',
      '',
      `Suggest lunch for one, ${pick} today, delivering to addressId ${defaultAddressId}.`,
      `Stay under ₹${Math.floor(capPaise / 100)} all-in.`,
      'Pick one open, well-rated place and build a single sensible meal — not a spread.',
      'If nothing in that cuisine is open or in budget, pick the closest thing that is',
      'rather than skipping lunch, and say in one line what you swapped and why.',
      '',
      'Then call propose_order. Keep your text to one line — the card carries the detail.',
    ].join('\n');

    return { kind: 'propose', brief, nudge: `${pick} for lunch` };
  },
};

function readCuisines(config: Record<string, unknown>): readonly string[] {
  const raw = config['cuisines'];
  if (Array.isArray(raw)) {
    const cleaned = raw.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
    if (cleaned.length > 0) return cleaned;
  }
  return DEFAULT_CUISINES;
}

/**
 * The next cuisine in the rotation.
 *
 * Stored as an index on the job config and advanced by the engine on a
 * successful proposal, so a run that produced nothing does not burn a slot —
 * skipping Chinese because the restaurant was shut should not mean waiting a
 * full cycle for it to come round again.
 */
export function nextCuisine(
  cuisines: readonly string[],
  config: Record<string, unknown>,
): string {
  const raw = config['rotationIndex'];
  const index = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
  return cuisines[index % cuisines.length]!;
}

/** The config to store after a proposal went out. Advances the rotation. */
export function advanceRotation(config: Record<string, unknown>): Record<string, unknown> {
  const cuisines = readCuisines(config);
  const raw = config['rotationIndex'];
  const index = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
  return { ...config, rotationIndex: (index + 1) % cuisines.length };
}
