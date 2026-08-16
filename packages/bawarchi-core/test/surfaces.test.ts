import { afterEach, describe, expect, it } from 'vitest';
import { careTools } from '../src/care/tools.js';
import { openDatabase } from '../src/db/client.js';
import type { OpenedDatabase } from '../src/db/client.js';
import { ephemeralSecrets } from '../src/db/identity.js';
import { BawarchiStore } from '../src/db/store.js';
import { shoppingTools } from '../src/kitchen/shopping.js';
import { kitchenTools } from '../src/kitchen/tools.js';
import { SURFACES, localToolsFor, surfaceOptions } from '../src/surfaces.js';
import type { SurfaceName } from '../src/surfaces.js';
import { PROPOSE_TOOL_NAME, buildToolSurface } from '../src/tools.js';
import type { LocalTool } from '../src/tools.js';
import { pantryTools } from '../src/triggers/pantry-tools.js';
import { scheduleTools } from '../src/triggers/schedule-tools.js';

/**
 * What each surface can reach.
 *
 * The token saving is the stated reason for narrowing, but it is not what
 * these assert — a byte count is a fine thing to measure and a poor thing to
 * pin a test to. What is asserted is reachability: a scheduled restock running
 * headless, with nobody watching, should not be holding the tool that unlinks
 * a household.
 */

const opened: OpenedDatabase[] = [];
afterEach(() => {
  while (opened.length) opened.pop()?.close();
});

function allLocalTools(): LocalTool[] {
  const handle = openDatabase({ file: ':memory:' });
  opened.push(handle);
  const store = new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets() });
  return [
    ...pantryTools(store),
    ...scheduleTools(store),
    ...kitchenTools({ store }),
    // Needs a Swiggy call; never invoked here, only counted.
    ...shoppingTools(() => Promise.resolve({ ok: true, data: {} }) as never),
    ...careTools(store),
  ];
}

function namesFor(surface: SurfaceName): string[] {
  return buildToolSurface(surfaceOptions(surface, allLocalTools())).definitions.map((d) => d.name);
}

describe('surfaces', () => {
  it('gives chat everything, because a person can ask for anything', () => {
    const names = namesFor('chat');
    expect(names).toContain('food__search_restaurants');
    expect(names).toContain('instamart__search_products');
    expect(names).toContain('pantry_list');
    expect(names).toContain('household_link');
    expect(names).toContain('group_settle');
  });

  it('keeps the pantry trigger off the Food server entirely', () => {
    const names = namesFor('pantry_check');
    expect(names.some((n) => n.startsWith('food__'))).toBe(false);
    expect(names).toContain('instamart__search_products');
    expect(names).toContain('instamart__update_cart');
  });

  it('denies a headless restock the tools it could only misuse', () => {
    // Nobody is watching this run, so "the gate would catch it" is the wrong
    // place to be relying on. It cannot reach them at all.
    const names = namesFor('pantry_check');
    for (const forbidden of [
      'household_unlink',
      'household_link',
      'trigger_disable',
      'address_remember',
      'group_plan',
      'recipe_read',
    ]) {
      expect(names, forbidden).not.toContain(forbidden);
    }
  });

  it('gives the tiffin trigger Food and no local tools', () => {
    const names = namesFor('tiffin');
    expect(names.some((n) => n.startsWith('instamart__'))).toBe(false);
    expect(names).toContain('food__search_restaurants');
    // What is in the cupboard has no bearing on which thali to order.
    expect(names).not.toContain('pantry_list');
  });

  it('leaves propose_order on every surface — it is the only way to spend', () => {
    for (const surface of Object.keys(SURFACES) as SurfaceName[]) {
      expect(namesFor(surface), surface).toContain(PROPOSE_TOOL_NAME);
    }
  });

  it('never exposes a money tool, whatever the surface', () => {
    for (const surface of Object.keys(SURFACES) as SurfaceName[]) {
      const names = namesFor(surface);
      for (const forbidden of ['place_food_order', 'checkout', 'confirm_order']) {
        expect(names.some((n) => n.endsWith(forbidden)), `${surface}/${forbidden}`).toBe(false);
      }
    }
  });

  it('actually narrows — the triggers are a fraction of chat', () => {
    const chat = namesFor('chat').length;
    expect(namesFor('pantry_check').length).toBeLessThan(chat / 2);
    expect(namesFor('tiffin').length).toBeLessThan(chat);
  });

  it('fails loudly on a local tool that does not exist', () => {
    // A surface that silently loses a tool it was written to use fails later,
    // headlessly, in front of nobody.
    expect(() =>
      localToolsFor({ domains: ['food'], localTools: ['pantry_teleport'] }, allLocalTools()),
    ).toThrow(/pantry_teleport/);
  });

  it('lists what was available when it fails, so the fix is obvious', () => {
    expect(() =>
      localToolsFor({ domains: ['food'], localTools: ['nope'] }, allLocalTools()),
    ).toThrow(/pantry_list/);
  });

  it('resolves in the order named, not the order defined', () => {
    const resolved = localToolsFor(
      { domains: ['instamart'], localTools: ['pantry_low', 'pantry_list'] },
      allLocalTools(),
    );
    expect(resolved.map((t) => t.definition.name)).toEqual(['pantry_low', 'pantry_list']);
  });
});
