import type { SwiggyDomain } from '@bawarchi/swiggy-kit';
import type { LocalTool } from './tools.js';

/**
 * Which tools each surface actually needs.
 *
 * `buildToolSurface` has always been able to drop a Swiggy server it does not
 * need; nothing used it. Meanwhile the trigger engine was handing a grocery
 * restock all 38 tools — every Food tool, the elder-care tools, the group-order
 * arithmetic — so the model had to pick `instamart__search_products` out of a
 * catalogue that also offered it `household_unlink`.
 *
 * Measured, that catalogue is ~11.2k tokens, and the split is not where you
 * would guess: Swiggy's verbatim tool descriptions are three quarters of it
 * (`food__update_food_cart` alone is 15% of the whole surface), while all
 * seventeen local tools together are under a quarter. So narrowing is mostly
 * about *not shipping the other server*, and the pantry trigger — which has no
 * business holding Food tools at all — is where nearly all of the saving is.
 *
 * The other reason to do this is honesty rather than tokens. A tiffin trigger
 * that can reach `household_unlink` is a tiffin trigger whose blast radius is
 * larger than its job, and the confirmation gate is not the right place to be
 * relying on for that.
 *
 * **Cost of the split:** each surface is its own prompt prefix, so three
 * surfaces means three caches instead of one. That is the right trade here —
 * chat is continuous and stays warm, while the triggers fire on a schedule and
 * may well go cold, but they are now small enough that a cold prefix is cheap.
 * It would *not* be the right trade at per-turn granularity, which is why this
 * is a fixed set of named surfaces rather than a filter computed per request.
 */

export type SurfaceName = 'chat' | 'pantry_check' | 'tiffin';

export interface SurfaceDefinition {
  /** Swiggy servers this surface may reach. */
  domains: readonly SwiggyDomain[];
  /**
   * Local tools by name, or `'all'` for the conversational surface.
   *
   * Enumerated rather than filtered by category, so adding a tool does not
   * silently widen a trigger: a new local tool reaches chat and nothing else
   * until someone names it here.
   */
  localTools: readonly string[] | 'all';
}

export const SURFACES: Readonly<Record<SurfaceName, SurfaceDefinition>> = {
  /** A person is typing. They can ask for anything, so it holds everything. */
  chat: {
    domains: ['food', 'instamart'],
    localTools: 'all',
  },

  /**
   * Groceries. It needs Instamart and the pantry, and nothing else — the
   * address is already recorded (the trigger skips without one) and there is
   * nobody to converse with, so the scheduling and household tools are dead
   * weight it could only misuse.
   */
  pantry_check: {
    domains: ['instamart'],
    localTools: ['pantry_list', 'pantry_low', 'pantry_adjust', 'instamart_price_many'],
  },

  /**
   * Lunch from a restaurant. Food only. No pantry — what is in the cupboard
   * has no bearing on which thali to order — and no local tools at all.
   */
  tiffin: {
    domains: ['food'],
    localTools: [],
  },
};

/**
 * The local tools a surface may hold, resolved against the full set.
 *
 * Throws on a name that does not exist, matching how `buildToolSurface` treats
 * an unknown Swiggy tool: a surface that silently loses a tool it was written
 * to use fails later, headlessly, in front of nobody.
 */
export function localToolsFor(
  surface: SurfaceDefinition,
  all: readonly LocalTool[],
): LocalTool[] {
  if (surface.localTools === 'all') return [...all];

  const byName = new Map(all.map((tool) => [tool.definition.name, tool]));
  return surface.localTools.map((name) => {
    const tool = byName.get(name);
    if (!tool) {
      throw new Error(
        `Surface names local tool "${name}", which does not exist. ` +
          `Available: ${[...byName.keys()].sort().join(', ')}.`,
      );
    }
    return tool;
  });
}

/** Everything a surface needs to build its `BawarchiAgent`. */
export function surfaceOptions(
  name: SurfaceName,
  all: readonly LocalTool[],
): { domains: readonly SwiggyDomain[]; localTools: LocalTool[] } {
  const surface = SURFACES[name];
  return { domains: surface.domains, localTools: localToolsFor(surface, all) };
}
