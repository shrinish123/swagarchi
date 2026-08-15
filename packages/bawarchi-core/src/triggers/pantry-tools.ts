import { z } from 'zod';
import { currentActor } from '../actor-scope.js';
import type { PantryItemRow } from '../db/schema.js';
import type { PantryItemInput } from '../db/store.js';
import type { LocalTool } from '../tools.js';
import { formatTenths } from './plan.js';

/**
 * The pantry, as tools the model can use in conversation.
 *
 * "We're out of milk" should update the manifest, and "what's running low"
 * should read it, without the household ever seeing a form. So these are
 * ordinary tools alongside the Swiggy ones — the model decides when a sentence
 * was about the pantry.
 *
 * Two properties keep that safe. They are **local**: no Swiggy call, no money,
 * nothing that survives being wrong except a row the user can correct in the
 * next sentence. And they take no user id — whose pantry this is comes from the
 * async actor scope, so the model cannot name a household, mistakenly or
 * otherwise. A tool call arriving with no scope refuses rather than guessing.
 *
 * Quantities cross this boundary as decimal strings ("0.5") because that is
 * what a person says and what a model will emit; they are converted to tenths
 * at the edge and are integers everywhere inside.
 */

export interface PantryStore {
  pantryFor(userId: string): PantryItemRow[];
  pantryItem(userId: string, name: string): PantryItemRow | undefined;
  lowStock(userId: string): PantryItemRow[];
  upsertPantryItem(userId: string, item: PantryItemInput): void;
  adjustPantryQuantity(userId: string, name: string, deltaTenths: number): PantryItemRow | undefined;
  removePantryItem(userId: string, name: string): boolean;
}

/** "0.5" → 5. Rejects anything that is not a sane, non-negative quantity. */
export function toTenths(value: string | number): number | undefined {
  const asNumber = typeof value === 'number' ? value : Number(value.trim());
  if (!Number.isFinite(asNumber) || asNumber < 0 || asNumber > 10_000) return undefined;
  return Math.round(asNumber * 10);
}

const setSchema = z.object({
  name: z.string().min(1).max(60),
  unit: z.string().min(1).max(20),
  quantity: z.union([z.string(), z.number()]),
  threshold: z.union([z.string(), z.number()]),
  restockTo: z.union([z.string(), z.number()]),
  category: z.string().max(40).optional(),
});

const adjustSchema = z.object({
  name: z.string().min(1).max(60),
  delta: z.union([z.string(), z.number()]),
});

const nameSchema = z.object({ name: z.string().min(1).max(60) });

/**
 * Build the pantry toolset.
 *
 * @param store the household state. The user is taken from the actor scope.
 */
export function pantryTools(store: PantryStore): LocalTool[] {
  const actor = (): string => {
    const userId = currentActor();
    if (!userId) {
      // Not a recoverable condition — it means a caller ran an agent turn
      // without establishing whose turn it is, and writing to a guessed
      // household is worse than failing.
      throw new Error('pantry tools called with no actor in scope');
    }
    return userId;
  };

  return [
    {
      definition: {
        name: 'pantry_list',
        description:
          'List what the household keeps in the pantry, with current levels and the ' +
          'level at which each item should be restocked. Use this before suggesting a ' +
          'grocery order, and to answer questions about what is in stock.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
      },
      run: () => {
        const rows = store.pantryFor(actor());
        if (rows.length === 0) {
          return 'The pantry manifest is empty. Ask the user what they usually keep in, then add items with pantry_set.';
        }
        return rows.map(describe).join('\n');
      },
    },

    {
      definition: {
        name: 'pantry_low',
        description:
          'List only the pantry items at or below their restock threshold. Cheaper and ' +
          'clearer than filtering pantry_list yourself.',
        input_schema: { type: 'object', properties: {}, additionalProperties: false },
      },
      run: () => {
        const rows = store.lowStock(actor());
        return rows.length === 0
          ? 'Nothing is below its threshold.'
          : rows.map(describe).join('\n');
      },
    },

    {
      definition: {
        name: 'pantry_set',
        description:
          'Add a pantry item or update it completely. Use when the user says what they ' +
          'keep in and how much, e.g. "we go through about 2 litres of milk a week, tell ' +
          'me when we are down to half a litre". Quantities are decimals in the unit you ' +
          'give, e.g. "0.5". Re-using an existing name updates that item rather than ' +
          'creating a second one.',
        input_schema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Item name as the household says it, e.g. "milk".' },
            unit: { type: 'string', description: 'Unit for all three quantities: l, kg, packet, dozen.' },
            quantity: { type: 'string', description: 'How much there is now.' },
            threshold: { type: 'string', description: 'At or below this, it goes on the restock list.' },
            restockTo: { type: 'string', description: 'How much to have after a restock.' },
            category: { type: 'string', description: 'Optional grouping, e.g. "dairy".' },
          },
          required: ['name', 'unit', 'quantity', 'threshold', 'restockTo'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = setSchema.safeParse(raw);
        if (!parsed.success) {
          return `Rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`;
        }
        const quantityTenths = toTenths(parsed.data.quantity);
        const thresholdTenths = toTenths(parsed.data.threshold);
        const restockTenths = toTenths(parsed.data.restockTo);
        if (quantityTenths === undefined || thresholdTenths === undefined || restockTenths === undefined) {
          return 'Rejected: quantities must be non-negative numbers like "2" or "0.5".';
        }
        if (restockTenths <= thresholdTenths) {
          // Otherwise the item is low the instant it is restocked and proposes
          // itself again the next morning, forever.
          return 'Rejected: restockTo must be greater than threshold, or the item would be low again immediately.';
        }
        store.upsertPantryItem(actor(), {
          name: parsed.data.name,
          unit: parsed.data.unit,
          quantityTenths,
          thresholdTenths,
          restockTenths,
          ...(parsed.data.category !== undefined ? { category: parsed.data.category } : {}),
        });
        return `Saved: ${parsed.data.name.toLowerCase()} — ${parsed.data.quantity}${parsed.data.unit} now, restock at ${parsed.data.threshold}${parsed.data.unit}.`;
      },
    },

    {
      definition: {
        name: 'pantry_adjust',
        description:
          'Move a pantry level up or down by an amount, without touching its thresholds. ' +
          'Use for "we finished the milk" (a negative delta) or "picked up 2kg of atta" ' +
          '(positive). Levels never go below zero.',
        input_schema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Existing item name.' },
            delta: {
              type: 'string',
              description: 'Signed change in the item\'s own unit, e.g. "-0.5" or "2".',
            },
          },
          required: ['name', 'delta'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = adjustSchema.safeParse(raw);
        if (!parsed.success) return 'Rejected: name and delta are required.';
        const magnitude = toTenths(
          typeof parsed.data.delta === 'number'
            ? Math.abs(parsed.data.delta)
            : parsed.data.delta.trim().replace(/^[+-]/, ''),
        );
        if (magnitude === undefined) {
          return 'Rejected: delta must be a number like "-0.5" or "2".';
        }
        const negative =
          typeof parsed.data.delta === 'number'
            ? parsed.data.delta < 0
            : parsed.data.delta.trim().startsWith('-');
        const userId = actor();
        if (!store.pantryItem(userId, parsed.data.name)) {
          return `There is no pantry item called "${parsed.data.name}". Add it with pantry_set first.`;
        }
        const updated = store.adjustPantryQuantity(
          userId,
          parsed.data.name,
          negative ? -magnitude : magnitude,
        );
        return updated ? `Updated: ${describe(updated)}` : 'Rejected: item not found.';
      },
    },

    {
      definition: {
        name: 'pantry_remove',
        description: 'Stop tracking a pantry item. Use when the household says they no longer keep it.',
        input_schema: {
          type: 'object',
          properties: { name: { type: 'string', description: 'Existing item name.' } },
          required: ['name'],
          additionalProperties: false,
        },
      },
      run: (raw) => {
        const parsed = nameSchema.safeParse(raw);
        if (!parsed.success) return 'Rejected: name is required.';
        return store.removePantryItem(actor(), parsed.data.name)
          ? `Removed ${parsed.data.name.toLowerCase()} from the pantry.`
          : `There is no pantry item called "${parsed.data.name}".`;
      },
    },
  ];
}

function describe(row: PantryItemRow): string {
  const low = row.quantityTenths <= row.thresholdTenths ? ' [LOW]' : '';
  const category = row.category ? ` (${row.category})` : '';
  return (
    `${row.name}${category}: ${formatTenths(row.quantityTenths)}${row.unit} ` +
    `(restock at ${formatTenths(row.thresholdTenths)}, up to ${formatTenths(row.restockTenths)})${low}`
  );
}
