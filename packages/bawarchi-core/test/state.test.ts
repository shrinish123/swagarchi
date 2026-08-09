import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/client.js';
import type { OpenedDatabase } from '../src/db/client.js';
import {
  KEY_ENV,
  PEPPER_ENV,
  ephemeralSecrets,
  loadIdentitySecrets,
  normalisePhone,
  openPhone,
  sealPhone,
  userKey,
} from '../src/db/identity.js';
import { BawarchiStore } from '../src/db/store.js';
import { ConfirmationGate } from '../src/gate.js';
import { createProposal } from '../src/proposal.js';
import type { CartSnapshot } from '../src/proposal.js';

const PHONE = '+91 90000 00000';
const CART: CartSnapshot = {
  restaurantId: 'rest_42',
  lines: [{ id: 'item_1', name: 'Biryani', quantity: 1, linePaise: 32_000 }],
  totalPaise: 32_000,
};

const opened: OpenedDatabase[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (opened.length) opened.pop()?.close();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryStore() {
  const handle = openDatabase({ file: ':memory:' });
  opened.push(handle);
  return new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets(), now: () => 1_000_000 });
}

async function tempFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bawarchi-'));
  tempDirs.push(dir);
  return join(dir, 'state.db');
}

// ─── identity ───────────────────────────────────────────────────────────────

describe('identity', () => {
  it('collapses every way a number can be written into one key', () => {
    const secrets = ephemeralSecrets();
    const keys = ['+91 90000 00000', '919000000000', '9000000000', '09000000000', '+919000000000']
      .map((p) => userKey(p, secrets));
    expect(new Set(keys).size).toBe(1);
  });

  it('does not produce a hash anyone can reverse with a phone book', () => {
    // Ten digits is a 10^10 search space — a bare sha256 is pseudonymisation
    // in name only. The pepper is what makes the digest actually opaque.
    const secrets = ephemeralSecrets();
    const bare = createHash('sha256').update(normalisePhone(PHONE)).digest('hex');
    expect(userKey(PHONE, secrets)).not.toBe(bare);
  });

  it('gives different deployments different keys for the same person', () => {
    expect(userKey(PHONE, ephemeralSecrets())).not.toBe(userKey(PHONE, ephemeralSecrets()));
  });

  it('round-trips a sealed number', () => {
    const secrets = ephemeralSecrets();
    expect(openPhone(sealPhone(PHONE, secrets), secrets)).toBe('+919000000000');
  });

  it('seals the same number differently every time', () => {
    // Otherwise the column is a lookup table: seal a guess, compare, done.
    const secrets = ephemeralSecrets();
    expect(sealPhone(PHONE, secrets)).not.toBe(sealPhone(PHONE, secrets));
  });

  it('fails loudly on a wrong key rather than returning something dialable', () => {
    const sealed = sealPhone(PHONE, ephemeralSecrets());
    expect(() => openPhone(sealed, ephemeralSecrets())).toThrow();
  });

  it('refuses to start without secrets instead of defaulting', () => {
    // A default pepper produces a system that looks pseudonymised and is not.
    expect(() => loadIdentitySecrets({})).toThrow(/BAWARCHI_ID_PEPPER/);
    expect(() =>
      loadIdentitySecrets({ [PEPPER_ENV]: 'x'.repeat(32) }),
    ).toThrow(/BAWARCHI_DB_KEY/);
    expect(() =>
      loadIdentitySecrets({ [PEPPER_ENV]: 'x'.repeat(32), [KEY_ENV]: Buffer.alloc(16).toString('base64') }),
    ).toThrow(/exactly 32 bytes/);
  });
});

// ─── the store ──────────────────────────────────────────────────────────────

describe('store', () => {
  it('never writes a phone number anywhere but the sealed column', async () => {
    const file = await tempFile();
    const handle = openDatabase({ file });
    opened.push(handle);
    const store = new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets() });

    const id = store.rememberUser(PHONE, { inbound: true });
    store.recordMessage({ userId: id, direction: 'in', kind: 'text', body: 'order biryani' });
    store.recordToolCall(id, {
      tool: 'get_food_cart',
      domain: 'food',
      status: 'ok',
      durationMs: 42,
      attempts: 1,
      sessionId: 'sess_1',
    });

    // Scan every text column of every table for the digits.
    const tables = handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const hits: string[] = [];
    for (const { name } of tables) {
      const rows = handle.sqlite.prepare(`SELECT * FROM "${name}"`).all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          if (typeof value === 'string' && value.includes('9000000000')) {
            hits.push(`${name}.${column}`);
          }
        }
      }
    }
    expect(hits).toEqual([]);
    expect(store.user(id)?.phoneSealed).toBeTruthy();
  });

  it('records tool calls as metadata, with no column for a payload', () => {
    // The compliance line: we log that a call happened and how it went, never
    // what came back. Enforced by the schema having nowhere to put it.
    const store = memoryStore();
    const id = store.rememberUser(PHONE);
    store.recordToolCall(id, {
      tool: 'search_restaurants',
      domain: 'food',
      status: 'error',
      durationMs: 900,
      attempts: 2,
      sessionId: 'sess_9',
      errorCode: 'UPSTREAM_TIMEOUT',
      reportId: 'ERR-123',
    });

    const [row] = store.recentToolCalls(id);
    expect(row).toMatchObject({ tool: 'search_restaurants', sessionId: 'sess_9', attempts: 2 });
    expect(Object.keys(row!)).not.toContain('body');
    expect(Object.keys(row!)).not.toContain('response');
  });

  it('is idempotent on repeat contact', () => {
    const store = memoryStore();
    expect(store.rememberUser(PHONE)).toBe(store.rememberUser('9000000000'));
  });

  it('tracks the 24-hour service window', () => {
    const handle = openDatabase({ file: ':memory:' });
    opened.push(handle);
    let clock = 1_000_000;
    const store = new BawarchiStore({
      db: handle.db,
      secrets: ephemeralSecrets(),
      now: () => clock,
    });

    const id = store.rememberUser(PHONE, { inbound: true });
    expect(store.withinServiceWindow(id)).toBe(true);

    clock += 25 * 60 * 60 * 1000;
    // Outside the window a proactive trigger needs an approved template.
    expect(store.withinServiceWindow(id)).toBe(false);
  });

  it('spots a redelivered webhook before it becomes a second order', () => {
    const store = memoryStore();
    const id = store.rememberUser(PHONE);
    expect(store.seenProviderMessage('wamid.abc')).toBe(false);
    store.recordMessage({
      userId: id,
      direction: 'in',
      kind: 'text',
      body: 'yes',
      providerId: 'wamid.abc',
    });
    expect(store.seenProviderMessage('wamid.abc')).toBe(true);
  });

  it('returns conversation history oldest-first', () => {
    const handle = openDatabase({ file: ':memory:' });
    opened.push(handle);
    let clock = 1_000;
    const store = new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets(), now: () => clock });
    const id = store.rememberUser(PHONE);
    for (const body of ['first', 'second', 'third']) {
      clock += 1_000;
      store.recordMessage({ userId: id, direction: 'in', kind: 'text', body });
    }
    expect(store.recentMessages(id).map((m) => m.body)).toEqual(['first', 'second', 'third']);
  });

  it('purges old conversation without touching the audit tables', () => {
    const handle = openDatabase({ file: ':memory:' });
    opened.push(handle);
    let clock = 1_000;
    const store = new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets(), now: () => clock });
    const id = store.rememberUser(PHONE);
    store.recordMessage({ userId: id, direction: 'in', kind: 'text', body: 'old' });
    store.recordToolCall(id, { tool: 'get_food_cart', domain: 'food', status: 'ok', durationMs: 1, attempts: 1 });
    clock = 10_000;
    store.recordMessage({ userId: id, direction: 'in', kind: 'text', body: 'new' });

    expect(store.purgeMessagesBefore(5_000)).toBe(1);
    expect(store.recentMessages(id).map((m) => m.body)).toEqual(['new']);
    expect(store.recentToolCalls(id)).toHaveLength(1);
  });

  it('keeps indeterminate placements in a queue a human can work', () => {
    const store = memoryStore();
    const id = store.rememberUser(PHONE);
    store.recordOrder({
      id: 'ord_1',
      userId: id,
      proposalId: 'prop_1',
      domain: 'food',
      outcome: 'indeterminate',
      totalPaise: 32_000,
    });
    store.recordOrder({
      id: 'ord_2',
      userId: id,
      proposalId: 'prop_2',
      domain: 'food',
      swiggyOrderId: 'SW-2',
      outcome: 'placed',
      totalPaise: 21_000,
    });

    expect(store.unreconciledOrders().map((o) => o.id)).toEqual(['ord_1']);
    // No swiggyOrderId, because there genuinely isn't one to record.
    expect(store.unreconciledOrders()[0]?.swiggyOrderId).toBeNull();

    store.reconcileOrder('ord_1', 'SW-1');
    expect(store.unreconciledOrders()).toEqual([]);
  });
});

// ─── durability ─────────────────────────────────────────────────────────────

describe('durable proposals', () => {
  it('survives the restart that happens while the user is deciding', async () => {
    // The whole reason the store exists: read the card, put the phone down,
    // tap yes four minutes later — by which time a deploy has happened.
    const file = await tempFile();
    const secrets = ephemeralSecrets();

    const first = openDatabase({ file });
    const beforeStore = new BawarchiStore({ db: first.db, secrets });
    const actorId = beforeStore.rememberUser(PHONE, { inbound: true });
    const before = new ConfirmationGate({ store: beforeStore.proposals });
    const proposal = before.propose(
      createProposal({
        addressId: 'addr_home',
        id: 'prop_1',
        actorId,
        kind: 'food_order',
        summary: 'Biryani from Paradise',
        cart: CART,
        now: Date.now(),
      }),
    );
    first.close();

    const second = openDatabase({ file });
    opened.push(second);
    const afterStore = new BawarchiStore({ db: second.db, secrets });
    const after = new ConfirmationGate({ store: afterStore.proposals });

    const restored = after.get(proposal.id);
    expect(restored?.summary).toBe('Biryani from Paradise');
    expect(restored?.cartHash).toBe(proposal.cartHash);
    expect(restored?.cart.totalPaise).toBe(32_000);

    const confirmed = after.confirm(
      proposal.id,
      { kind: 'affirmative', via: 'button', evidence: 'tapped yes' },
      actorId,
    );
    expect(confirmed.ok).toBe(true);
  });

  it('persists status transitions, not just the in-memory copy', async () => {
    // `transition()` exists because `proposal.status = x` writes nothing to a
    // persistent store — the bug this asserts against is silent.
    const file = await tempFile();
    const secrets = ephemeralSecrets();

    const first = openDatabase({ file });
    const store1 = new BawarchiStore({ db: first.db, secrets });
    const actorId = store1.rememberUser(PHONE);
    const gate1 = new ConfirmationGate({ store: store1.proposals });
    gate1.propose(
      createProposal({ addressId: 'addr_home', id: 'p', actorId, kind: 'food_order', summary: 's', cart: CART, now: Date.now() }),
    );
    gate1.confirm('p', { kind: 'affirmative', via: 'text', evidence: 'yes' }, actorId);
    first.close();

    const second = openDatabase({ file });
    opened.push(second);
    const store2 = new BawarchiStore({ db: second.db, secrets });
    expect(store2.proposals.get('p')?.status).toBe('confirmed');

    // And a second yes after the restart is refused, not re-minted.
    const gate2 = new ConfirmationGate({ store: store2.proposals });
    const again = gate2.confirm('p', { kind: 'affirmative', via: 'text', evidence: 'yes' }, actorId);
    expect(again).toMatchObject({ ok: false, reason: 'already-confirmed' });
  });

  it('rejects a stranger confirming a restored proposal', async () => {
    const file = await tempFile();
    const secrets = ephemeralSecrets();
    const handle = openDatabase({ file });
    opened.push(handle);
    const store = new BawarchiStore({ db: handle.db, secrets });
    const mine = store.rememberUser(PHONE);
    const theirs = store.rememberUser('+919111111111');
    const gate = new ConfirmationGate({ store: store.proposals });
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p', actorId: mine, kind: 'food_order', summary: 's', cart: CART, now: Date.now() }),
    );

    const attempt = gate.confirm('p', { kind: 'affirmative', via: 'text', evidence: 'yes' }, theirs);
    expect(attempt).toMatchObject({ ok: false, reason: 'wrong-actor' });
  });

  it('keeps the single-use guarantee that the synchronous store exists to protect', async () => {
    // Two taps in the same tick, exactly one order.
    //
    // Verified non-vacuous by injecting a suspension point between the token
    // read and the token delete in `execute`: this assertion then reports two
    // placements. That gap is precisely what an async store would open, and
    // it is why `ProposalStore` is synchronous.
    const handle = openDatabase({ file: ':memory:' });
    opened.push(handle);
    const store = new BawarchiStore({ db: handle.db, secrets: ephemeralSecrets() });
    const actorId = store.rememberUser(PHONE);
    const gate = new ConfirmationGate({ store: store.proposals });
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p', actorId, kind: 'food_order', summary: 's', cart: CART, now: Date.now() }),
    );
    const token = gate.confirm('p', { kind: 'affirmative', via: 'button', evidence: 'yes' }, actorId);
    expect(token.ok).toBe(true);
    if (!token.ok) return;

    let placements = 0;
    const readCart = () => Promise.resolve(CART);
    const perform = () => {
      placements += 1;
      return Promise.resolve('SW-1');
    };

    const [a, b] = await Promise.all([
      gate.execute(token.token, readCart, perform),
      gate.execute(token.token, readCart, perform),
    ]);

    expect(placements).toBe(1);
    expect([a.status, b.status].sort()).toEqual(['executed', 'refused']);
    expect(store.proposals.get('p')?.status).toBe('executed');
  });

  it('expires pending proposals across a restart', async () => {
    const file = await tempFile();
    const secrets = ephemeralSecrets();
    const created = 1_000_000;

    const first = openDatabase({ file });
    const store1 = new BawarchiStore({ db: first.db, secrets });
    const actorId = store1.rememberUser(PHONE);
    new ConfirmationGate({ store: store1.proposals, now: () => created }).propose(
      createProposal({
        addressId: 'addr_home',
        id: 'p',
        actorId,
        kind: 'food_order',
        summary: 's',
        cart: CART,
        now: created,
        ttlMs: 60_000,
      }),
    );
    first.close();

    const second = openDatabase({ file });
    opened.push(second);
    const store2 = new BawarchiStore({ db: second.db, secrets });
    const gate = new ConfirmationGate({
      store: store2.proposals,
      now: () => created + 120_000,
    });

    expect(gate.expireStale()).toBe(1);
    expect(store2.proposals.get('p')?.status).toBe('expired');
  });
});
