import { formatTenths, jobConfig } from './plan.js';
import type { TriggerContext, TriggerHandler, TriggerPlan } from './plan.js';

/**
 * The pantry trigger: what has run out, bought back before anyone notices.
 *
 * The decision — which items are low — is a comparison between two integer
 * columns, made here. The model's job starts after that: find each item on
 * Instamart at a sensible price and size, build one cart, and propose it.
 *
 * Two things this deliberately does not do. It does not tell the agent which
 * product to buy, because `lastSpinId` is a hint from a previous order and
 * stock and price move — the agent searches and picks. And it does not pass
 * quantities as Instamart pack sizes, because "restock 2 litres" and "buy the
 * 2L pack" are different statements and only the household knows which they
 * meant; the brief states the shortfall and lets the agent size the pack.
 */

export const PANTRY_TRIGGER_KIND = 'pantry_check';

export const pantryTrigger: TriggerHandler = {
  kind: PANTRY_TRIGGER_KIND,

  plan(context: TriggerContext): TriggerPlan {
    const { lowStock, defaultAddressId } = context;

    if (lowStock.length === 0) {
      return { kind: 'skip', reason: 'nothing below its threshold' };
    }
    if (!defaultAddressId) {
      // Without an address there is nothing to propose against, and guessing
      // one delivers someone's groceries to the wrong flat.
      return { kind: 'skip', reason: 'no default delivery address set' };
    }

    const config = jobConfig(context.job);
    const capPaise = typeof config['capPaise'] === 'number' ? config['capPaise'] : undefined;

    const lines = lowStock.map((item) => {
      const shortfall = Math.max(0, item.restockTenths - item.quantityTenths);
      const have = `${formatTenths(item.quantityTenths)} ${item.unit}`;
      const want = `${formatTenths(shortfall)} ${item.unit}`;
      const hint = item.lastSpinId ? ` (last time: product ${item.lastSpinId})` : '';
      return `- ${item.name}: ${have} left, needs about ${want}${hint}`;
    });

    const brief = [
      'This is a scheduled pantry restock, not a message from the user.',
      '',
      'These items are at or below the level the household set:',
      ...lines,
      '',
      `Build one Instamart cart covering them, delivering to addressId ${defaultAddressId}.`,
      'Search for each item and pick a sensible pack size and price — the quantities',
      'above are the shortfall, not a pack size. Any product id shown is a hint from a',
      'previous order; check it is still in stock and sensibly priced before reusing it.',
      capPaise !== undefined
        ? `Keep the cart under ₹${Math.floor(capPaise / 100)}. Drop the least urgent items to stay under it.`
        : '',
      'Skip anything you cannot find rather than substituting something different.',
      '',
      'Then call propose_order. Do not send a chatty preamble — the household gets a',
      'confirmation card, and your text sits above it.',
    ]
      .filter((line) => line !== '')
      .join('\n');

    const names = lowStock.map((item) => item.name);
    return { kind: 'propose', brief, nudge: summarise(names) };
  },
};

/** "milk, eggs and 2 more" — fits a template slot and reads on a lock screen. */
export function summarise(names: readonly string[]): string {
  if (names.length === 0) return 'a few things';
  if (names.length === 1) return names[0]!;
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}
