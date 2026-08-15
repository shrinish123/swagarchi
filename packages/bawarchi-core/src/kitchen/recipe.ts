import type { PantryItemRow } from '../db/schema.js';
import { canonicalItemName } from '../db/store.js';
import { formatTenths } from '../triggers/plan.js';

/**
 * A recipe, minus what is already in the house.
 *
 * The interesting half of "paste a recipe, get a cart" is not the extraction —
 * a model reads an ingredient list perfectly well. It is the subtraction, and
 * subtraction is where a wrong answer costs money: buying a second kilo of atta
 * because the manifest said "atta" and the recipe said "flour" is exactly the
 * failure that makes someone stop pasting recipes.
 *
 * So the rule here is **conservative in the direction of asking, never in the
 * direction of assuming**. Three cases:
 *
 *   - The pantry has the item in the same unit, and enough of it → skip it.
 *   - The pantry has it in the same unit but not enough → buy the shortfall.
 *   - The pantry does not track it, **or tracks it in a different unit** →
 *     buy the whole amount, and say why.
 *
 * That third clause is the one that matters. No unit conversion is attempted
 * anywhere in this product (see ADR 0010): "2 cups of milk" against a pantry
 * holding "1.5 l" is not a comparison we can make honestly, so we do not
 * pretend to. The household sees the item on the list with a note, and can drop
 * it in one message.
 */

export interface Ingredient {
  name: string;
  /** As written in the recipe: "2", "1.5", "a pinch". Free text on purpose. */
  quantity?: string | undefined;
  /** "l", "kg", "cups", "tbsp". Compared only for exact equality. */
  unit?: string | undefined;
}

export type NeedReason =
  /** Not in the pantry manifest at all. */
  | 'not-tracked'
  /** Tracked, but the recipe measures it in units we cannot convert. */
  | 'unit-mismatch'
  /** Tracked in the same unit, but there is not enough. */
  | 'short'
  /** Tracked, same unit, enough of it. Not bought. */
  | 'in-stock';

export interface IngredientNeed {
  ingredient: Ingredient;
  reason: NeedReason;
  /** True when this should go in the cart. */
  buy: boolean;
  /** Human-readable amount to buy, when we can state one. */
  shortfall?: string | undefined;
  /** What the pantry says, for the household to sanity-check against. */
  have?: string | undefined;
}

export interface RecipePlan {
  needs: IngredientNeed[];
  /** Just the ones to buy — what the cart is built from. */
  toBuy: IngredientNeed[];
  /** Ingredients confirmed already in the house. */
  skipped: IngredientNeed[];
}

/** "1.5" → 15 tenths. Undefined for "a pinch", "to taste", "" — deliberately. */
export function quantityTenths(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  // Accept a leading number and ignore any trailing words ("2 large").
  const match = /^(\d+(?:\.\d+)?)/.exec(trimmed);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0 || value > 10_000) return undefined;
  return Math.round(value * 10);
}

/** Units match only when they are written the same way, modulo case and plural. */
function sameUnit(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (u: string) => u.trim().toLowerCase().replace(/s$/, '');
  return norm(a) === norm(b);
}

export function planRecipe(
  ingredients: readonly Ingredient[],
  pantry: readonly PantryItemRow[],
): RecipePlan {
  const shelf = new Map(pantry.map((row) => [row.name, row]));

  const needs = ingredients.map((ingredient): IngredientNeed => {
    const row = shelf.get(canonicalItemName(ingredient.name));

    if (!row) {
      return { ingredient, reason: 'not-tracked', buy: true };
    }

    const have = `${formatTenths(row.quantityTenths)}${row.unit}`;

    // Measurability is checked before units, because an unmeasurable amount
    // makes the unit question moot: "a pinch of salt" has no unit to compare,
    // and treating that as a mismatch would buy salt every time someone makes
    // dal. Tracked plus unmeasurable is the one case where we assume the house
    // has it — running out occasionally beats a jar a week.
    const wanted = quantityTenths(ingredient.quantity);
    if (wanted === undefined) {
      return { ingredient, reason: 'in-stock', buy: false, have };
    }

    if (!sameUnit(ingredient.unit, row.unit)) {
      // A real amount, in a unit we cannot subtract. Buy it and be explicit —
      // guessing a conversion here is how someone ends up with six litres of
      // milk because a recipe said "cups".
      return { ingredient, reason: 'unit-mismatch', buy: true, have };
    }

    if (row.quantityTenths >= wanted) {
      return { ingredient, reason: 'in-stock', buy: false, have };
    }

    const short = wanted - row.quantityTenths;
    return {
      ingredient,
      reason: 'short',
      buy: true,
      shortfall: `${formatTenths(short)}${row.unit}`,
      have,
    };
  });

  return {
    needs,
    toBuy: needs.filter((n) => n.buy),
    skipped: needs.filter((n) => !n.buy),
  };
}

/** The plan as text for the model, which turns it into searches. */
export function describePlan(plan: RecipePlan): string {
  if (plan.toBuy.length === 0) {
    return 'Everything this needs is already in the pantry. Tell the household that rather than building a cart.';
  }

  const lines = plan.toBuy.map((need) => {
    const amount = need.shortfall ?? [need.ingredient.quantity, need.ingredient.unit].filter(Boolean).join(' ');
    const suffix =
      need.reason === 'unit-mismatch'
        ? ` (pantry has ${need.have}, but in a different unit — can't compare, so buying it)`
        : need.reason === 'short'
          ? ` (pantry has ${need.have})`
          : '';
    return `- ${need.ingredient.name}${amount ? `: ${amount}` : ''}${suffix}`;
  });

  const skipped = plan.skipped.map((n) => n.ingredient.name);
  const tail =
    skipped.length > 0
      ? `\n\nAlready in the pantry, do not buy: ${skipped.join(', ')}.`
      : '';

  return `Buy these:\n${lines.join('\n')}${tail}`;
}
