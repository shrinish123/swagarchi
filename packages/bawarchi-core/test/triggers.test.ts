import { afterEach, describe, expect, it } from 'vitest';
import { withActor } from '../src/actor-scope.js';
import type { AgentTurn, TurnInput } from '../src/agent.js';
import { openDatabase } from '../src/db/client.js';
import type { OpenedDatabase } from '../src/db/client.js';
import { ephemeralSecrets } from '../src/db/identity.js';
import type { IdentitySecrets } from '../src/db/identity.js';
import { BawarchiStore } from '../src/db/store.js';
import { createProposal } from '../src/proposal.js';
import type { CartSnapshot } from '../src/proposal.js';
import { EVERY_DAY_MASK, WEEKDAYS_MASK, nextRunAfter } from '../src/schedule.js';
import { TriggerEngine } from '../src/triggers/engine.js';
import { pantryTrigger, summarise } from '../src/triggers/pantry.js';
import { pantryTools, toTenths } from '../src/triggers/pantry-tools.js';
import { scheduleTools } from '../src/triggers/schedule-tools.js';
import { advanceRotation, nextCuisine, tiffinTrigger } from '../src/triggers/tiffin.js';
import { ServiceWindowSender } from '../src/whatsapp/sender.js';
import type {
  MessageSender,
  SendReceipt,
  TemplateSender,
  WhatsAppButton,
  WhatsAppListRow,
} from '../src/whatsapp/sender.js';

const PHONE = '+919000000000';
const NOW = Date.parse('2026-08-17T08:00:00+05:30'); // a Monday

const CART: CartSnapshot = {
  addressId: 'addr_1',
  lines: [{ id: 'spin_1', name: 'Milk 1L', quantity: 2, linePaise: 12_000 }],
  totalPaise: 24_000,
};

const opened: OpenedDatabase[] = [];
afterEach(() => {
  while (opened.length) opened.pop()?.close();
});

function freshStore(secrets: IdentitySecrets = ephemeralSecrets(), now = () => NOW) {
  const handle = openDatabase({ file: ':memory:' });
  opened.push(handle);
  return new BawarchiStore({ db: handle.db, secrets, now });
}

/** Records everything sent, so assertions can look at the actual traffic. */
class RecordingSender implements MessageSender, TemplateSender {
  readonly texts: string[] = [];
  readonly cards: Array<{ body: string; buttons: readonly WhatsAppButton[] }> = [];
  readonly lists: Array<{ body: string; buttonText: string; rows: readonly WhatsAppListRow[] }> = [];
  readonly templates: Array<{ name: string; params?: readonly string[] }> = [];

  sendText(_to: string, body: string): Promise<SendReceipt> {
    this.texts.push(body);
    return Promise.resolve({ providerId: `t${this.texts.length}` });
  }
  sendList(
    _to: string,
    body: string,
    buttonText: string,
    rows: readonly WhatsAppListRow[],
  ): Promise<SendReceipt> {
    this.lists.push({ body, buttonText, rows });
    return Promise.resolve({ providerId: `l${this.lists.length}` });
  }
  sendButtons(_to: string, body: string, buttons: readonly WhatsAppButton[]): Promise<SendReceipt> {
    this.cards.push({ body, buttons });
    return Promise.resolve({ providerId: `c${this.cards.length}` });
  }
  sendTemplate(
    _to: string,
    template: { name: string; languageCode: string; bodyParams?: readonly string[] },
  ): Promise<SendReceipt> {
    this.templates.push({
      name: template.name,
      ...(template.bodyParams ? { params: template.bodyParams } : {}),
    });
    return Promise.resolve({ providerId: `tpl${this.templates.length}` });
  }
}

/** An agent that returns a canned turn and remembers what it was briefed with. */
function fakeAgent(turn: (input: TurnInput) => AgentTurn) {
  const briefs: string[] = [];
  return {
    briefs,
    turn(input: TurnInput): Promise<AgentTurn> {
      briefs.push(input.text);
      return Promise.resolve(turn(input));
    },
  };
}

function proposalTurn(actorId: string, id = 'prop_1'): AgentTurn {
  return {
    outcome: 'proposal',
    text: 'Restock basket ready.',
    proposal: createProposal({
      id,
      actorId,
      kind: 'instamart_order',
      summary: 'Milk and eggs from Instamart',
      addressId: 'addr_1',
      cart: CART,
      now: NOW,
    }),
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
    iterations: 1,
  };
}

// ─── pantry state ───────────────────────────────────────────────────────────

describe('pantry storage', () => {
  it('treats differently-typed names as one shelf', () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    store.upsertPantryItem(user, {
      name: 'Milk',
      unit: 'l',
      quantityTenths: 20,
      thresholdTenths: 5,
      restockTenths: 20,
    });
    store.upsertPantryItem(user, {
      name: '  milk ',
      unit: 'l',
      quantityTenths: 3,
      thresholdTenths: 5,
      restockTenths: 20,
    });
    const rows = store.pantryFor(user);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.quantityTenths).toBe(3);
  });

  it('lists exactly what is at or below threshold', () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    store.upsertPantryItem(user, { name: 'milk', unit: 'l', quantityTenths: 3, thresholdTenths: 5, restockTenths: 20 });
    store.upsertPantryItem(user, { name: 'atta', unit: 'kg', quantityTenths: 50, thresholdTenths: 10, restockTenths: 50 });
    // Exactly at threshold counts as low — "at or below".
    store.upsertPantryItem(user, { name: 'eggs', unit: 'dozen', quantityTenths: 10, thresholdTenths: 10, restockTenths: 30 });

    expect(store.lowStock(user).map((r) => r.name)).toEqual(['eggs', 'milk']);
  });

  it('clamps a level at zero rather than storing a negative', () => {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    store.upsertPantryItem(user, { name: 'milk', unit: 'l', quantityTenths: 5, thresholdTenths: 5, restockTenths: 20 });
    const updated = store.adjustPantryQuantity(user, 'milk', -50);
    expect(updated?.quantityTenths).toBe(0);
  });

  it('keeps two households' + " pantries apart", () => {
    const store = freshStore();
    const a = store.rememberUser('+919000000001');
    const b = store.rememberUser('+919000000002');
    store.upsertPantryItem(a, { name: 'milk', unit: 'l', quantityTenths: 1, thresholdTenths: 5, restockTenths: 20 });
    expect(store.lowStock(a)).toHaveLength(1);
    expect(store.lowStock(b)).toHaveLength(0);
  });
});

// ─── job claiming ───────────────────────────────────────────────────────────

describe('job claiming', () => {
  function withJob() {
    const store = freshStore();
    const user = store.rememberUser(PHONE);
    store.putJob({
      id: 'job_1',
      userId: user,
      kind: 'pantry_check',
      runAtMinute: 480,
      weekdayMask: EVERY_DAY_MASK,
      nextRunAt: NOW - 1,
    });
    return { store, user };
  }

  it('lets exactly one caller win', () => {
    const { store } = withJob();
    expect(store.claimJob('job_1', NOW)).toBe(true);
    expect(store.claimJob('job_1', NOW)).toBe(false);
  });

  it('reclaims a stale claim so a crashed run does not wedge the job forever', () => {
    const { store } = withJob();
    expect(store.claimJob('job_1', NOW)).toBe(true);
    // Eleven minutes later, past the ten-minute staleness window.
    expect(store.claimJob('job_1', NOW + 11 * 60_000)).toBe(true);
  });

  it('releasing clears the claim and arms the next slot', () => {
    const { store } = withJob();
    store.claimJob('job_1', NOW);
    const next = nextRunAfter({ runAtMinute: 480, weekdayMask: EVERY_DAY_MASK }, NOW);
    store.releaseJob('job_1', { nextRunAt: next, outcome: 'proposed' });

    const row = store.job('job_1');
    expect(row?.claimedAt).toBeNull();
    expect(row?.nextRunAt).toBe(next);
    expect(row?.lastOutcome).toBe('proposed');
    expect(store.dueJobs(NOW)).toHaveLength(0);
  });
});

// ─── planning ───────────────────────────────────────────────────────────────

describe('pantry trigger planning', () => {
  const baseJob = {
    id: 'job_1',
    userId: 'u',
    kind: 'pantry_check',
    runAtMinute: 480,
    weekdayMask: EVERY_DAY_MASK,
    enabled: 1,
    configJson: null,
    nextRunAt: NOW,
    lastRunAt: null,
    claimedAt: null,
    lastOutcome: null,
    createdAt: NOW,
  };

  const lowItem = {
    id: 'p1',
    userId: 'u',
    name: 'milk',
    category: 'dairy',
    unit: 'l',
    quantityTenths: 3,
    thresholdTenths: 5,
    restockTenths: 20,
    lastSpinId: 'spin_9',
    updatedAt: NOW,
  };

  it('skips without spending a token when nothing is low', () => {
    const plan = pantryTrigger.plan({
      job: baseJob,
      userId: 'u',
      now: NOW,
      pantry: [lowItem],
      lowStock: [],
      recentOrders: [],
      defaultAddressId: 'addr_1',
    });
    expect(plan).toEqual({ kind: 'skip', reason: 'nothing below its threshold' });
  });

  it('refuses to guess an address', () => {
    const plan = pantryTrigger.plan({
      job: baseJob,
      userId: 'u',
      now: NOW,
      pantry: [lowItem],
      lowStock: [lowItem],
      recentOrders: [],
      defaultAddressId: undefined,
    });
    expect(plan.kind).toBe('skip');
  });

  it('briefs the shortfall, not the pack size, and flags the hint as a hint', () => {
    const plan = pantryTrigger.plan({
      job: { ...baseJob, configJson: JSON.stringify({ capPaise: 80_000 }) },
      userId: 'u',
      now: NOW,
      pantry: [lowItem],
      lowStock: [lowItem],
      recentOrders: [],
      defaultAddressId: 'addr_1',
    });
    if (plan.kind !== 'propose') throw new Error('expected a proposal plan');
    expect(plan.brief).toContain('milk: 0.3 l left, needs about 1.7 l');
    expect(plan.brief).toContain('spin_9');
    expect(plan.brief).toContain('hint');
    expect(plan.brief).toContain('₹800');
    expect(plan.brief).toContain('addr_1');
    expect(plan.nudge).toBe('milk');
  });
});

describe('tiffin trigger planning', () => {
  const job = {
    id: 'job_t',
    userId: 'u',
    kind: 'tiffin',
    runAtMinute: 735,
    weekdayMask: WEEKDAYS_MASK,
    enabled: 1,
    configJson: null,
    nextRunAt: NOW,
    lastRunAt: null,
    claimedAt: null,
    lastOutcome: null,
    createdAt: NOW,
  };

  const context = {
    job,
    userId: 'u',
    now: NOW,
    pantry: [],
    lowStock: [],
    recentOrders: [],
    defaultAddressId: 'addr_1',
  };

  it('does not suggest lunch on top of lunch already coming', () => {
    const plan = tiffinTrigger.plan({
      ...context,
      recentOrders: [
        {
          id: 'o1',
          userId: 'u',
          proposalId: 'p1',
          domain: 'food',
          swiggyOrderId: 'ord_1',
          outcome: 'placed',
          totalPaise: 30_000,
          createdAt: NOW - 60 * 60 * 1000,
          reconciledAt: null,
        },
      ],
    });
    expect(plan.kind).toBe('skip');
  });

  it('rotates rather than repeating', () => {
    const cuisines = ['North Indian', 'Chinese', 'Biryani'];
    let config: Record<string, unknown> = { cuisines };
    const picks: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      picks.push(nextCuisine(cuisines, config));
      config = advanceRotation(config);
    }
    expect(picks).toEqual(['North Indian', 'Chinese', 'Biryani', 'North Indian']);
  });

  it('carries the cap into the brief', () => {
    const plan = tiffinTrigger.plan({
      ...context,
      job: { ...job, configJson: JSON.stringify({ capPaise: 25_000 }) },
    });
    if (plan.kind !== 'propose') throw new Error('expected a proposal plan');
    expect(plan.brief).toContain('₹250');
  });
});

// ─── the engine ─────────────────────────────────────────────────────────────

describe('TriggerEngine', () => {
  function setup(options: { inWindow: boolean; withTemplate?: boolean }) {
    const secrets = ephemeralSecrets();
    const store = freshStore(secrets, () => NOW);
    const userId = store.rememberUser(PHONE, options.inWindow ? { inbound: true } : {});
    store.setDefaultAddress(userId, 'addr_1');
    store.upsertPantryItem(userId, {
      name: 'milk',
      unit: 'l',
      quantityTenths: 3,
      thresholdTenths: 5,
      restockTenths: 20,
    });
    store.putJob({
      id: 'job_1',
      userId,
      kind: 'pantry_check',
      runAtMinute: 480,
      weekdayMask: EVERY_DAY_MASK,
      nextRunAt: NOW - 1,
    });

    const wire = new RecordingSender();
    const sender = new ServiceWindowSender({
      sender: wire,
      templates: wire,
      ...(options.withTemplate
        ? { nudgeTemplate: { name: 'bawarchi_nudge', languageCode: 'en' } }
        : {}),
    });
    const agent = fakeAgent(() => proposalTurn(userId));
    const engine = new TriggerEngine({
      store,
      agentFor: () => agent,
      sender,
      secrets,
      handlers: [pantryTrigger, tiffinTrigger],
      now: () => NOW,
    });
    // `secrets` is returned because the sealed phone number only opens with the
    // key it was sealed under — an engine built with a fresh set fails inside
    // `openPhone`, which is a real guarantee but not the one under test here.
    return { store, userId, wire, agent, engine, secrets };
  }

  it('proposes with a card carrying the proposal id', async () => {
    const { engine, wire, agent } = setup({ inWindow: true });
    const [outcome] = await engine.tick();

    expect(outcome).toEqual({ status: 'proposed', proposalId: 'prop_1' });
    expect(agent.briefs[0]).toContain('scheduled pantry restock');
    expect(wire.cards).toHaveLength(1);
    expect(wire.cards[0]?.buttons.map((b) => b.id)).toEqual([
      'bawarchi_confirm:prop_1',
      'bawarchi_reject:prop_1',
    ]);
    // The card is the priced cart, not the model's prose.
    expect(wire.cards[0]?.body).toContain('Milk 1L');
    expect(wire.cards[0]?.body).toContain('₹240');
  });

  it('never runs the same slot twice', async () => {
    const { engine, wire } = setup({ inWindow: true });
    await engine.tick();
    // Second tick: the job has been re-armed for tomorrow, so nothing is due.
    const second = await engine.tick();
    expect(second).toHaveLength(0);
    expect(wire.cards).toHaveLength(1);
  });

  it('re-arms even when the run fails, so tomorrow still happens', async () => {
    const { store, secrets } = setup({ inWindow: true });
    const broken = new TriggerEngine({
      store,
      agentFor: () => ({ turn: () => Promise.reject(new Error('model unavailable')) }),
      sender: new ServiceWindowSender({ sender: new RecordingSender() }),
      secrets,
      handlers: [pantryTrigger],
      now: () => NOW,
      onError: () => {},
    });
    const [outcome] = await broken.tick();
    expect(outcome).toEqual({ status: 'failed', reason: 'model unavailable' });

    const row = store.job('job_1');
    expect(row?.claimedAt).toBeNull();
    expect(row?.nextRunAt).toBeGreaterThan(NOW);
    expect(row?.lastOutcome).toContain('failed');
  });

  it('outside the 24h window sends a template and mints no proposal', async () => {
    const { engine, wire } = setup({ inWindow: false, withTemplate: true });
    const [outcome] = await engine.tick();

    expect(outcome).toEqual({ status: 'nudged' });
    expect(wire.templates).toEqual([{ name: 'bawarchi_nudge', params: ['milk'] }]);
    expect(wire.cards).toHaveLength(0);
    expect(wire.texts).toHaveLength(0);
  });

  it('suppresses rather than sending free-form text outside the window', async () => {
    const { engine, wire } = setup({ inWindow: false, withTemplate: false });
    const [outcome] = await engine.tick();

    expect(outcome?.status).toBe('suppressed');
    expect(wire.texts).toHaveLength(0);
    expect(wire.templates).toHaveLength(0);
  });

  it('says something when the agent produces no proposal', async () => {
    const { store, wire, secrets } = setup({ inWindow: true });
    const engine = new TriggerEngine({
      store,
      agentFor: () => fakeAgent(() => ({
        outcome: 'reply',
        text: 'Nothing in stock worth ordering.',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
        iterations: 1,
      })),
      sender: new ServiceWindowSender({ sender: wire, templates: wire }),
      secrets,
      handlers: [pantryTrigger],
      now: () => NOW,
    });

    const [outcome] = await engine.tick();
    expect(outcome).toEqual({ status: 'no-proposal', reason: 'reply' });
    expect(wire.texts).toEqual(['Nothing in stock worth ordering.']);
    expect(wire.cards).toHaveLength(0);
  });

  it('skips silently when nothing is low', async () => {
    const { store, engine, wire } = setup({ inWindow: true });
    const userId = store.rememberUser(PHONE, { inbound: true });
    store.adjustPantryQuantity(userId, 'milk', 100);

    const [outcome] = await engine.tick();
    expect(outcome?.status).toBe('skipped');
    expect(wire.cards).toHaveLength(0);
    expect(wire.texts).toHaveLength(0);
  });
});

// ─── local tools ────────────────────────────────────────────────────────────

describe('pantry tools', () => {
  function tools() {
    const store = freshStore();
    const userId = store.rememberUser(PHONE);
    return { store, userId, tools: pantryTools(store) };
  }

  function byName(list: ReturnType<typeof pantryTools>, name: string) {
    const found = list.find((t) => t.definition.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  }

  it('refuses to act with no household in scope', () => {
    const { tools: list } = tools();
    // Throws synchronously, before any store call — the point is that no write
    // is ever attempted without a household, not that the failure is graceful.
    expect(() => byName(list, 'pantry_list').run({})).toThrow(/actor/);
  });

  it('writes to the household in scope and nowhere else', async () => {
    const { store, userId, tools: list } = tools();
    const other = store.rememberUser('+919000000002');

    await withActor(userId, async () => {
      await byName(list, 'pantry_set').run({
        name: 'Milk',
        unit: 'l',
        quantity: '2',
        threshold: '0.5',
        restockTo: '2',
      });
    });

    expect(store.pantryFor(userId)).toHaveLength(1);
    expect(store.pantryFor(other)).toHaveLength(0);
  });

  it('rejects a restock level that would make the item instantly low again', async () => {
    const { userId, tools: list } = tools();
    const result = await withActor(userId, () =>
      Promise.resolve(
        byName(list, 'pantry_set').run({
          name: 'milk',
          unit: 'l',
          quantity: '2',
          threshold: '2',
          restockTo: '2',
        }),
      ),
    );
    expect(String(result)).toMatch(/greater than threshold/);
  });

  it('reads a negative delta as usage', async () => {
    const { store, userId, tools: list } = tools();
    store.upsertPantryItem(userId, {
      name: 'milk',
      unit: 'l',
      quantityTenths: 20,
      thresholdTenths: 5,
      restockTenths: 20,
    });
    await withActor(userId, () => Promise.resolve(byName(list, 'pantry_adjust').run({ name: 'milk', delta: '-0.5' })));
    expect(store.pantryItem(userId, 'milk')?.quantityTenths).toBe(15);
  });

  it('will not adjust an item that was never added', async () => {
    const { userId, tools: list } = tools();
    const result = await withActor(userId, () =>
      Promise.resolve(byName(list, 'pantry_adjust').run({ name: 'ghee', delta: '1' })),
    );
    expect(String(result)).toMatch(/no pantry item/i);
  });
});

describe('schedule tools', () => {
  it('records an address and then accepts a routine that uses it', async () => {
    const store = freshStore();
    const userId = store.rememberUser(PHONE);
    const list = scheduleTools(store, () => NOW);
    const find = (name: string) => {
      const t = list.find((x) => x.definition.name === name);
      if (!t) throw new Error(name);
      return t;
    };

    await withActor(userId, async () => {
      await find('address_remember').run({ addressId: 'addr_7' });
      await find('trigger_set').run({ kind: 'tiffin', time: '12:15' });
    });

    expect(store.user(userId)?.defaultAddressId).toBe('addr_7');
    const jobs = store.jobsFor(userId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.runAtMinute).toBe(735);
    expect(jobs[0]?.weekdayMask).toBe(WEEKDAYS_MASK);
  });

  it('replaces a routine rather than creating a second one', async () => {
    const store = freshStore();
    const userId = store.rememberUser(PHONE);
    const list = scheduleTools(store, () => NOW);
    const set = list.find((x) => x.definition.name === 'trigger_set')!;

    await withActor(userId, async () => {
      await set.run({ kind: 'pantry_check', time: '08:00' });
      await set.run({ kind: 'pantry_check', time: '09:30' });
    });

    const jobs = store.jobsFor(userId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.runAtMinute).toBe(570);
  });

  it('keeps the rotation across a time change', async () => {
    const store = freshStore();
    const userId = store.rememberUser(PHONE);
    const list = scheduleTools(store, () => NOW);
    const set = list.find((x) => x.definition.name === 'trigger_set')!;

    await withActor(userId, async () => {
      await set.run({ kind: 'tiffin', time: '12:15' });
    });
    store.putJob({
      id: store.jobsFor(userId)[0]!.id,
      userId,
      kind: 'tiffin',
      runAtMinute: 735,
      weekdayMask: WEEKDAYS_MASK,
      nextRunAt: NOW,
      config: { rotationIndex: 3 },
    });
    await withActor(userId, async () => {
      await set.run({ kind: 'tiffin', time: '13:00' });
    });

    const config = JSON.parse(store.jobsFor(userId)[0]!.configJson!) as Record<string, unknown>;
    expect(config['rotationIndex']).toBe(3);
  });

  it('rejects a time it cannot parse instead of guessing one', async () => {
    const store = freshStore();
    const userId = store.rememberUser(PHONE);
    const set = scheduleTools(store, () => NOW).find((x) => x.definition.name === 'trigger_set')!;
    const result = await withActor(userId, () => Promise.resolve(set.run({ kind: 'tiffin', time: 'lunchtime' })));
    expect(String(result)).toMatch(/24-hour clock/);
    expect(store.jobsFor(userId)).toHaveLength(0);
  });
});

describe('helpers', () => {
  it('converts decimal quantities to tenths and rejects nonsense', () => {
    expect(toTenths('0.5')).toBe(5);
    expect(toTenths('2')).toBe(20);
    expect(toTenths(1.25)).toBe(13); // rounded — tenths is the resolution
    expect(toTenths('-1')).toBeUndefined();
    expect(toTenths('lots')).toBeUndefined();
  });

  it('summarises a list for a notification slot', () => {
    expect(summarise(['milk'])).toBe('milk');
    expect(summarise(['milk', 'eggs'])).toBe('milk and eggs');
    expect(summarise(['milk', 'eggs', 'atta', 'dal'])).toBe('milk, eggs and 2 more');
  });
});
