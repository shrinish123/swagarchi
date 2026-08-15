import { afterEach, describe, expect, it } from 'vitest';
import { withActor } from '../src/actor-scope.js';
import { careTools } from '../src/care/tools.js';
import { openDatabase } from '../src/db/client.js';
import type { OpenedDatabase } from '../src/db/client.js';
import { ephemeralSecrets } from '../src/db/identity.js';
import { BawarchiStore } from '../src/db/store.js';
import { kitchenTools } from '../src/kitchen/tools.js';
import type { LocalTool } from '../src/tools.js';
import { buildToolSurface } from '../src/tools.js';

const PHONE = '+919000000000';

const opened: OpenedDatabase[] = [];
afterEach(() => {
  while (opened.length) opened.pop()?.close();
});

function freshStore() {
  const handle = openDatabase({ file: ':memory:' });
  opened.push(handle);
  return new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets() });
}

function pick(list: readonly LocalTool[], name: string): LocalTool {
  const found = list.find((t) => t.definition.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

// ─── kitchen tools ──────────────────────────────────────────────────────────

describe('recipe_plan', () => {
  it('subtracts the pantry of the household in scope', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    store.upsertPantryItem(user, {
      name: 'toor dal',
      unit: 'kg',
      quantityTenths: 20,
      thresholdTenths: 2,
      restockTenths: 20,
    });

    const tools = kitchenTools({ store });
    const result = await withActor(user, () =>
      Promise.resolve(
        pick(tools, 'recipe_plan').run({
          ingredients: [
            { name: 'toor dal', quantity: '1', unit: 'kg' },
            { name: 'paneer', quantity: '200', unit: 'g' },
          ],
        }),
      ),
    );

    expect(String(result)).toContain('paneer');
    expect(String(result)).toContain('Already in the pantry, do not buy: toor dal');
  });

  it('refuses without a household in scope', () => {
    const tools = kitchenTools({ store: freshStore() });
    expect(() => pick(tools, 'recipe_plan').run({ ingredients: [{ name: 'x' }] })).toThrow(/actor/);
  });
});

describe('recipe_read', () => {
  it('will not fetch something on a private network', async () => {
    const tools = kitchenTools({
      store: freshStore(),
      fetchOptions: {
        resolve: () => Promise.resolve(['169.254.169.254']),
        fetchImpl: (() => {
          throw new Error('should not fetch');
        }),
      },
    });
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const result = await withActor(user, () =>
      pick(tools, 'recipe_read').run({ url: 'https://evil.example/x' }),
    );
    expect(String(result)).toMatch(/private network/);
    expect(String(result)).toMatch(/paste the ingredients/);
  });
});

describe('compare_cook_vs_order', () => {
  it('reports the verdict without pricing anyone\'s time', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const tools = kitchenTools({ store });
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(tools, 'compare_cook_vs_order').run({
            ingredientsRupees: 400,
            servings: 4,
            cookMinutes: 40,
            orderRupees: 320,
            orderMinutes: 30,
          }),
        ),
      ),
    );
    expect(result).toContain('Verdict: cook');
    expect(result).toMatch(/do not tell/i);
  });

  it('rejects impossible inputs rather than dividing by zero', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const tools = kitchenTools({ store });
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(tools, 'compare_cook_vs_order').run({
            ingredientsRupees: 100,
            servings: 0,
            orderRupees: 200,
          }),
        ),
      ),
    );
    expect(result).toMatch(/^Rejected/);
  });
});

describe('group_plan', () => {
  const tools = () => kitchenTools({ store: freshStore() });

  it('returns one order when it fits', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(tools(), 'group_plan').run({
            members: [
              { member: 'asha', items: [{ name: 'thali', rupees: 200 }] },
              { member: 'biju', items: [{ name: 'biryani', rupees: 300 }] },
            ],
          }),
        ),
      ),
    );
    expect(result).toContain('One order');
    expect(result).toContain('₹500');
  });

  it('tells the household up front that it will take several orders', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(tools(), 'group_plan').run({
            members: [
              { member: 'asha', items: [{ name: 'a', rupees: 400 }] },
              { member: 'biju', items: [{ name: 'b', rupees: 450 }] },
              { member: 'chandra', items: [{ name: 'c', rupees: 380 }] },
            ],
          }),
        ),
      ),
    );
    expect(result).toContain('2 orders');
    expect(result).toMatch(/ONE AT A TIME/);
  });

  it('refuses to split one person across orders', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(tools(), 'group_plan').run({
            members: [{ member: 'asha', items: [{ name: 'feast', rupees: 1200 }] }],
          }),
        ),
      ),
    );
    expect(result).toMatch(/asha alone comes to ₹1200/);
    expect(result).toMatch(/do not split their items/i);
  });
});

describe('group_settle', () => {
  it('will not settle against a payer who is not in the group', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(kitchenTools({ store }), 'group_settle').run({
            members: [
              { member: 'asha', rupees: 200 },
              { member: 'biju', rupees: 300 },
            ],
            chargedRupees: 550,
            payer: 'chandra',
          }),
        ),
      ),
    );
    expect(result).toMatch(/not one of the members/);
  });

  it('produces shares that add up, and never asks for a UPI id', async () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    const result = String(
      await withActor(user, () =>
        Promise.resolve(
          pick(kitchenTools({ store }), 'group_settle').run({
            members: [
              { member: 'asha', rupees: 200 },
              { member: 'biju', rupees: 300 },
            ],
            chargedRupees: 550,
            payer: 'asha',
          }),
        ),
      ),
    );
    expect(result).toContain('asha paid ₹550');
    expect(result).toMatch(/Never ask anyone for a UPI ID/);
  });
});

// ─── elder care ─────────────────────────────────────────────────────────────

describe('managed households', () => {
  it('links, lists and unlinks under the caregiver', async () => {
    const store = freshStore();
    const caregiver = store.rememberUser(PHONE);
    const tools = careTools(store);

    await withActor(caregiver, async () => {
      await pick(tools, 'household_link').run({
        label: 'Amma',
        addressId: 'addr_chennai',
        note: 'no chilli',
      });
    });

    const rows = store.managedHouseholds(caregiver);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toBe('amma');
    expect(rows[0]?.caregiverId).toBe(caregiver);

    const listed = String(await withActor(caregiver, () => Promise.resolve(pick(tools, 'household_list').run({}))));
    expect(listed).toContain('addr_chennai');
    expect(listed).toContain('no chilli');

    await withActor(caregiver, () => Promise.resolve(pick(tools, 'household_unlink').run({ label: 'amma' })));
    expect(store.managedHouseholds(caregiver)).toHaveLength(0);
  });

  it('keeps one caregiver\'s households invisible to another', async () => {
    const store = freshStore();
    const a = store.rememberUser('+919000000001');
    const b = store.rememberUser('+919000000002');
    const tools = careTools(store);

    await withActor(a, () =>
      Promise.resolve(pick(tools, 'household_link').run({ label: 'amma', addressId: 'addr_1' })),
    );

    const seenByB = String(await withActor(b, () => Promise.resolve(pick(tools, 'household_list').run({}))));
    expect(seenByB).toMatch(/No other households/);
    expect(store.managedHousehold(b, 'amma')).toBeUndefined();
  });

  it('re-linking a label moves the address rather than adding a second', () => {
    const store = freshStore();
    const caregiver = store.rememberUser(PHONE);
    store.linkHousehold(caregiver, { label: 'amma', addressId: 'addr_1' });
    store.linkHousehold(caregiver, { label: 'Amma', addressId: 'addr_2' });

    const rows = store.managedHouseholds(caregiver);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.addressId).toBe('addr_2');
  });

  it('tells the model to name the household on the card', async () => {
    const store = freshStore();
    const caregiver = store.rememberUser(PHONE);
    const result = String(
      await withActor(caregiver, () =>
        Promise.resolve(
          pick(careTools(store), 'household_link').run({ label: 'amma', addressId: 'addr_1' }),
        ),
      ),
    );
    // The misdirection risk is addressing, and the card is where it is caught.
    expect(result).toMatch(/confirmation card/);
  });
});

// ─── the surface as a whole ─────────────────────────────────────────────────

describe('tool surface with every local tool', () => {
  it('exposes them all without colliding with a Swiggy tool', () => {
    const store = freshStore();
    const locals = [...kitchenTools({ store }), ...careTools(store)];
    const surface = buildToolSurface({ localTools: locals });

    for (const local of locals) {
      expect(surface.resolveLocal(local.definition.name)).toBeDefined();
      // A local tool must never resolve as a Swiggy call.
      expect(surface.resolve(local.definition.name)).toBeUndefined();
    }
  });

  it('still refuses a local tool that shadows a forbidden name', () => {
    expect(() =>
      buildToolSurface({
        localTools: [
          {
            definition: { name: 'checkout', description: 'x', input_schema: { type: 'object' } },
            run: () => 'no',
          },
        ],
      }),
    ).toThrow(/not reachable from the model/);
  });
});
