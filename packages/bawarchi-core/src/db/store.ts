import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { CartSnapshot, ProposalStatus, ProposedAction } from '../proposal.js';
import type { ProposalPatch, ProposalStore } from '../proposal-store.js';
import type { BawarchiDb } from './client.js';
import {
  jobs,
  managedHouseholds,
  messages,
  orders,
  pantryItems,
  proposals,
  toolCalls,
  users,
} from './schema.js';
import type {
  JobRow,
  ManagedHouseholdRow,
  MessageRow,
  OrderRow,
  PantryItemRow,
  ToolCallRow,
} from './schema.js';
import { sealPhone, userKey } from './identity.js';
import type { IdentitySecrets } from './identity.js';

/**
 * Reading and writing the household's state.
 *
 * Everything here takes a **hashed** user key, never a phone number. The number
 * is normalised, hashed, and sealed once at the edge — `rememberUser` — and
 * from then on the rest of the system, the agent and the gate included, only
 * ever handles the digest. That is not politeness; it is what makes it true
 * that a leaked trajectory, audit log, or `tool_calls` row identifies nobody.
 */

// ─── proposals ──────────────────────────────────────────────────────────────

/**
 * A durable `ProposalStore`.
 *
 * Synchronous throughout, which better-sqlite3 makes free. Note that the
 * pending → confirmed transition does *not* rely on that: `confirmPending`
 * carries its own `WHERE status = 'pending'`, so it is one conditional
 * statement rather than a read the caller acts on. See `ProposalStore` for why
 * the difference matters, and why the synchronous version was only ever safe
 * for a single process.
 */
export class SqliteProposalStore implements ProposalStore {
  constructor(private readonly db: BawarchiDb) {}

  async put(proposal: ProposedAction): Promise<void> {
    await this.db
      .insert(proposals)
      .values({
        id: proposal.id,
        // The gate's `actorId` is already a hashed key by the time it gets
        // here; the adapter hashes on ingress.
        userId: proposal.actorId,
        kind: proposal.kind,
        summary: proposal.summary,
        addressId: proposal.addressId,
        cartJson: JSON.stringify(proposal.cart),
        cartHash: proposal.cartHash,
        totalPaise: proposal.cart.totalPaise,
        status: proposal.status,
        createdAt: proposal.createdAt,
        expiresAt: proposal.expiresAt,
      })
      ;
  }

  async get(id: string): Promise<ProposedAction | undefined> {
    const row = await this.db.select().from(proposals).where(eq(proposals.id, id)).limit(1);
    return row[0] ? hydrate(row[0]!) : undefined;
  }

  async update(id: string, patch: ProposalPatch): Promise<void> {
    await this.db
      .update(proposals)
      .set({
        status: patch.status,
        ...(patch.confirmedAt !== undefined ? { confirmedAt: patch.confirmedAt } : {}),
        ...(patch.confirmedVia !== undefined ? { confirmedVia: patch.confirmedVia } : {}),
        ...(patch.executedAt !== undefined ? { executedAt: patch.executedAt } : {}),
      })
      .where(eq(proposals.id, id))
      ;
  }

  async confirmPending(id: string, patch: ProposalPatch): Promise<ProposedAction | undefined> {
    // The condition lives in the statement, not in the caller. `RETURNING`
    // reports whether this call was the one that made the transition — zero
    // rows means it was already confirmed, rejected or expired, and the caller
    // must treat that as a refusal rather than retrying.
    const rows = await this.db
      .update(proposals)
      .set({
        status: patch.status,
        ...(patch.confirmedAt !== undefined ? { confirmedAt: patch.confirmedAt } : {}),
        ...(patch.confirmedVia !== undefined ? { confirmedVia: patch.confirmedVia } : {}),
      })
      .where(and(eq(proposals.id, id), eq(proposals.status, 'pending')))
      .returning()
      ;
    const row = rows[0];
    return row ? hydrate(row) : undefined;
  }

  async pending(): Promise<ProposedAction[]> {
    const rows = await this.db
      .select()
      .from(proposals)
      .where(eq(proposals.status, 'pending'))
      ;

  }
}

function hydrate(row: typeof proposals.$inferSelect): ProposedAction {
  return {
    id: row.id,
    actorId: row.userId,
    kind: row.kind as ProposedAction['kind'],
    summary: row.summary,
    addressId: row.addressId,
    cart: JSON.parse(row.cartJson) as CartSnapshot,
    cartHash: row.cartHash,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    status: row.status as ProposalStatus,
  };
}

// ─── everything else ────────────────────────────────────────────────────────

export interface RecordedToolCall {
  tool: string;
  domain: string;
  status: 'ok' | 'error';
  durationMs: number;
  attempts: number;
  sessionId?: string | undefined;
  errorCode?: string | undefined;
  reportId?: string | undefined;
}

export interface RecordedOrder {
  id: string;
  userId: string;
  proposalId: string;
  domain: string;
  swiggyOrderId?: string | undefined;
  /** Straight from `placeOrderSafely`. `indeterminate` is a first-class value. */
  outcome: 'placed' | 'placed-despite-error' | 'not-placed' | 'indeterminate';
  totalPaise: number;
}

export interface StoreOptions {
  db: BawarchiDb;
  secrets: IdentitySecrets;
  now?: () => number;
}

export class BawarchiStore {
  readonly proposals: SqliteProposalStore;
  private readonly db: BawarchiDb;
  private readonly secrets: IdentitySecrets;
  private readonly now: () => number;

  constructor(options: StoreOptions) {
    this.db = options.db;
    this.secrets = options.secrets;
    this.now = options.now ?? Date.now;
    this.proposals = new SqliteProposalStore(options.db);
  }

  /**
   * Turn a phone number into a user key, creating the row on first contact.
   *
   * The **only** function that accepts a raw phone number. Callers upstream of
   * this line hold one; callers downstream hold a digest.
   */
  async rememberUser(phone: string, options: { inbound?: boolean } = {}): Promise<string> {
    const id = userKey(phone, this.secrets);
    const at = this.now();

    await this.db
      .insert(users)
      .values({
        id,
        phoneSealed: sealPhone(phone, this.secrets),
        createdAt: at,
        lastSeenAt: at,
        ...(options.inbound ? { lastInboundAt: at } : {}),
      })
      .onConflictDoUpdate({
        target: users.id,
        set: {
          lastSeenAt: at,
          // Re-sealing on every message would churn the column for no gain;
          // the number has not changed.
          ...(options.inbound ? { lastInboundAt: at } : {}),
        },
      })
      ;

    return id;
  }

  async user(id: string) {
    return await this.db.select().from(users).where(eq(users.id, id)).limit(1);
  }

  async setDefaultAddress(id: string, addressId: string): Promise<void> {
    await this.db.update(users).set({ defaultAddressId: addressId }).where(eq(users.id, id));
  }

  /**
   * Whether we may send a free-form message, per Meta's 24-hour rule. Outside
   * the window a proactive trigger needs an approved template instead.
   */
  withinServiceWindow(id: string, windowMs = 24 * 60 * 60 * 1000): boolean {
    const row = this.user(id);
    return row?.lastInboundAt != null && this.now() - row.lastInboundAt < windowMs;
  }

  // ─── conversation ─────────────────────────────────────────────────────────

  recordMessage(entry: {
    userId: string;
    direction: 'in' | 'out';
    kind: 'text' | 'interactive' | 'template';
    body: string;
    providerId?: string | undefined;
  }): void {
    await this.db
      .insert(messages)
      .values({
        userId: entry.userId,
        direction: entry.direction,
        kind: entry.kind,
        body: entry.body,
        ...(entry.providerId !== undefined ? { providerId: entry.providerId } : {}),
        at: this.now(),
      })
      ;
  }

  /** Oldest first, which is the order a model needs them in. */
  async recentMessages(userId: string, limit = 20): Promise<MessageRow[]> {
    return await this.db
      .select()
      .from(messages)
      .where(eq(messages.userId, userId))
      .orderBy(desc(messages.at), desc(messages.id))
      .limit(limit);
    return rows.reverse();
  }

  /**
   * True if this provider message id has been seen before.
   *
   * WhatsApp redelivers on any non-2xx, and a redelivered "yes" that gets
   * processed twice is a second order.
   */
  async seenProviderMessage(providerId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.providerId, providerId))
      .limit(1);
    return rows.length > 0;
  }

  /** Retention. Conversation history is kept because the agent needs it, not forever. */
  async purgeMessagesBefore(cutoff: number): Promise<number> {
    const deleted = await this.db.delete(messages).where(lt(messages.at, cutoff)).returning({ id: messages.id });
    return deleted.length;
  }

  // ─── orders ───────────────────────────────────────────────────────────────

  async recordOrder(order: RecordedOrder): Promise<void> {
    await this.db
      .insert(orders)
      .values({
        id: order.id,
        userId: order.userId,
        proposalId: order.proposalId,
        domain: order.domain,
        ...(order.swiggyOrderId !== undefined ? { swiggyOrderId: order.swiggyOrderId } : {}),
        outcome: order.outcome,
        totalPaise: order.totalPaise,
        createdAt: this.now(),
      })
      ;
  }

  /**
   * Placements we could not establish either way.
   *
   * This is a work queue, not a report. Every row is a household that may or
   * may not have dinner coming, and the only way to close one is for a person
   * to look. Surfacing it is the point of storing `indeterminate` at all.
   */
  async unreconciledOrders(): Promise<OrderRow[]> {
    return await this.db
      .select()
      .from(orders)
      .where(and(eq(orders.outcome, 'indeterminate'), isNull(orders.reconciledAt)))
      .orderBy(asc(orders.createdAt))
      ;
  }

  async reconcileOrder(id: string, swiggyOrderId?: string): Promise<void> {
    await this.db
      .update(orders)
      .set({
        reconciledAt: this.now(),
        ...(swiggyOrderId !== undefined ? { swiggyOrderId } : {}),
      })
      .where(eq(orders.id, id))
      ;
  }

  async ordersFor(userId: string, limit = 10): Promise<OrderRow[]> {
    return await this.db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.createdAt))
      .limit(limit)
      ;
  }

  // ─── observability ────────────────────────────────────────────────────────

  /**
   * One row per Swiggy call. Metadata only — no arguments, no response bodies.
   *
   * Wire it to `SessionOptions.onToolCall` and the required log line
   * (`tool`, `user_id_hash`, `session_id`, `duration_ms`, `status`) is produced
   * by construction rather than by remembering to write it.
   */
  async recordToolCall(userId: string, call: RecordedToolCall): Promise<void> {
    await this.db
      .insert(toolCalls)
      .values({
        userId,
        tool: call.tool,
        domain: call.domain,
        status: call.status,
        durationMs: call.durationMs,
        attempts: call.attempts,
        ...(call.sessionId !== undefined ? { sessionId: call.sessionId } : {}),
        ...(call.errorCode !== undefined ? { errorCode: call.errorCode } : {}),
        ...(call.reportId !== undefined ? { reportId: call.reportId } : {}),
        at: this.now(),
      })
      ;
  }

  async recentToolCalls(userId: string, limit = 50): Promise<ToolCallRow[]> {
    return await this.db
      .select()
      .from(toolCalls)
      .where(eq(toolCalls.userId, userId))
      .orderBy(desc(toolCalls.at))
      .limit(limit)
      ;
  }

  // ─── pantry ───────────────────────────────────────────────────────────────

  /**
   * Add an item or update the one already there.
   *
   * Names are lowercased and trimmed on the way in, so "Milk" and "milk " are
   * the same shelf. Without that the unique index does nothing useful and a
   * household ends up restocking milk twice.
   */
  async upsertPantryItem(userId: string, item: PantryItemInput): Promise<void> {
    const name = canonicalItemName(item.name);
    const at = this.now();
    await this.db
      .insert(pantryItems)
      .values({
        id: `${userId.slice(0, 12)}:${name}`,
        userId,
        name,
        ...(item.category !== undefined ? { category: item.category } : {}),
        unit: item.unit,
        quantityTenths: item.quantityTenths,
        thresholdTenths: item.thresholdTenths,
        restockTenths: item.restockTenths,
        ...(item.lastSpinId !== undefined ? { lastSpinId: item.lastSpinId } : {}),
        updatedAt: at,
      })
      .onConflictDoUpdate({
        target: [pantryItems.userId, pantryItems.name],
        set: {
          ...(item.category !== undefined ? { category: item.category } : {}),
          unit: item.unit,
          quantityTenths: item.quantityTenths,
          thresholdTenths: item.thresholdTenths,
          restockTenths: item.restockTenths,
          ...(item.lastSpinId !== undefined ? { lastSpinId: item.lastSpinId } : {}),
          updatedAt: at,
        },
      })
      ;
  }

  async pantryFor(userId: string): Promise<PantryItemRow[]> {
    return await this.db
      .select()
      .from(pantryItems)
      .where(eq(pantryItems.userId, userId))
      .orderBy(asc(pantryItems.category), asc(pantryItems.name))
      ;
  }

  async pantryItem(userId: string, name: string): Promise<PantryItemRow | undefined> {
    return await this.db
      .select()
      .from(pantryItems)
      .where(and(eq(pantryItems.userId, userId), eq(pantryItems.name, canonicalItemName(name))))
      .limit(1);
  }

  /** Everything at or below its own threshold — the restock list. */
  async lowStock(userId: string): Promise<PantryItemRow[]> {
    return await this.db
      .select()
      .from(pantryItems)
      .where(
        and(
          eq(pantryItems.userId, userId),
          lte(pantryItems.quantityTenths, pantryItems.thresholdTenths),
        ),
      )
      .orderBy(asc(pantryItems.name))
      ;
  }

  /**
   * Move a level by a delta, clamped at zero.
   *
   * Clamped rather than allowed negative: "we used two more litres than we had"
   * is a data-entry slip, and storing it would make the restock quantity wrong
   * in the direction of over-ordering.
   */
  async adjustPantryQuantity(userId: string, name: string, deltaTenths: number): Promise<PantryItemRow | undefined> {
    const canonical = canonicalItemName(name);
    await this.db
      .update(pantryItems)
      .set({
        quantityTenths: sql`max(0, ${pantryItems.quantityTenths} + ${deltaTenths})`,
        updatedAt: this.now(),
      })
      .where(and(eq(pantryItems.userId, userId), eq(pantryItems.name, canonical)))
      ;
    return this.pantryItem(userId, canonical);
  }

  /** Remember which Instamart product actually worked, for next time. */
  async notePantrySpin(userId: string, name: string, spinId: string): Promise<void> {
    await this.db
      .update(pantryItems)
      .set({ lastSpinId: spinId, updatedAt: this.now() })
      .where(and(eq(pantryItems.userId, userId), eq(pantryItems.name, canonicalItemName(name))))
      ;
  }

  async removePantryItem(userId: string, name: string): Promise<boolean> {
    return (
      await this.db
        .delete(pantryItems)
        .where(and(eq(pantryItems.userId, userId), eq(pantryItems.name, canonicalItemName(name))))
        .run().changes > 0
    );
  }

  // ─── jobs ─────────────────────────────────────────────────────────────────

  async putJob(job: NewJob): Promise<void> {
    await this.db
      .insert(jobs)
      .values({
        id: job.id,
        userId: job.userId,
        kind: job.kind,
        runAtMinute: job.runAtMinute,
        weekdayMask: job.weekdayMask,
        enabled: job.enabled === false ? 0 : 1,
        ...(job.config !== undefined ? { configJson: JSON.stringify(job.config) } : {}),
        nextRunAt: job.nextRunAt,
        createdAt: this.now(),
      })
      .onConflictDoUpdate({
        target: jobs.id,
        set: {
          runAtMinute: job.runAtMinute,
          weekdayMask: job.weekdayMask,
          enabled: job.enabled === false ? 0 : 1,
          ...(job.config !== undefined ? { configJson: JSON.stringify(job.config) } : {}),
          nextRunAt: job.nextRunAt,
        },
      })
      ;
  }

  async jobsFor(userId: string): Promise<JobRow[]> {
    return await this.db.select().from(jobs).where(eq(jobs.userId, userId)).orderBy(asc(jobs.kind));
  }

  async job(id: string): Promise<JobRow | undefined> {
    return await this.db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
  }

  async setJobEnabled(id: string, enabled: boolean): Promise<void> {
    await this.db
      .update(jobs)
      .set({ enabled: enabled ? 1 : 0 })
      .where(eq(jobs.id, id))
      ;
  }

  /** Enabled jobs whose slot has arrived. Claiming is separate and atomic. */
  async dueJobs(now: number): Promise<JobRow[]> {
    return await this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.enabled, 1), lte(jobs.nextRunAt, now)))
      .orderBy(asc(jobs.nextRunAt))
      ;
  }

  /**
   * Take exclusive ownership of a job run. True only for the winner.
   *
   * The whole double-fire defence is that this is one statement: SQLite applies
   * it atomically, so a second caller sees zero changed rows. A read-then-write
   * would leave a window in which both callers believe they own the run, and a
   * double-fired trigger is a second confirmation card for an order the
   * household already has coming.
   *
   * A claim older than `staleAfterMs` is reclaimable — otherwise a process that
   * dies mid-run leaves the job permanently stuck.
   */
  async claimJob(id: string, now: number, staleAfterMs = 10 * 60 * 1000): Promise<boolean> {
    return (
      await this.db
        .update(jobs)
        .set({ claimedAt: now })
        .where(
          and(
            eq(jobs.id, id),
            or(isNull(jobs.claimedAt), lt(jobs.claimedAt, now - staleAfterMs)),
          ),
        )
        .run().changes === 1
    );
  }

  /** Finish a run: clear the claim, record what happened, arm the next slot. */
  async releaseJob(id: string, result: { nextRunAt: number; outcome: string; ranAt?: number }): Promise<void> {
    await this.db
      .update(jobs)
      .set({
        claimedAt: null,
        lastRunAt: result.ranAt ?? this.now(),
        lastOutcome: result.outcome,
        nextRunAt: result.nextRunAt,
      })
      .where(eq(jobs.id, id))
      ;
  }

  /** Jobs armed for the future — what a "what's scheduled" reply reads. */
  async upcomingJobs(userId: string, now: number): Promise<JobRow[]> {
    return await this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.userId, userId), eq(jobs.enabled, 1), gt(jobs.nextRunAt, now)))
      .orderBy(asc(jobs.nextRunAt))
      ;
  }

  // ─── managed households ───────────────────────────────────────────────────

  /**
   * Link a household the caregiver orders for.
   *
   * `addressId` is one of the **caregiver's own** Swiggy addresses. There is no
   * second account and no second identity — see the note on the table.
   */
  linkHousehold(
    caregiverId: string,
    household: { label: string; addressId: string; note?: string | undefined },
  ): void {
    const label = canonicalItemName(household.label);
    await this.db
      .insert(managedHouseholds)
      .values({
        id: `${caregiverId.slice(0, 12)}:${label}`,
        caregiverId,
        label,
        addressId: household.addressId,
        ...(household.note !== undefined ? { note: household.note } : {}),
        createdAt: this.now(),
      })
      .onConflictDoUpdate({
        target: [managedHouseholds.caregiverId, managedHouseholds.label],
        set: {
          addressId: household.addressId,
          ...(household.note !== undefined ? { note: household.note } : {}),
        },
      })
      ;
  }

  async managedHouseholds(caregiverId: string): Promise<ManagedHouseholdRow[]> {
    return await this.db
      .select()
      .from(managedHouseholds)
      .where(eq(managedHouseholds.caregiverId, caregiverId))
      .orderBy(asc(managedHouseholds.label))
      ;
  }

  async managedHousehold(caregiverId: string, label: string): Promise<ManagedHouseholdRow | undefined> {
    return await this.db
      .select()
      .from(managedHouseholds)
      .where(
        and(
          eq(managedHouseholds.caregiverId, caregiverId),
          eq(managedHouseholds.label, canonicalItemName(label)),
        ),
      )
      .limit(1);
  }

  async unlinkHousehold(caregiverId: string, label: string): Promise<boolean> {
    return (
      await this.db
        .delete(managedHouseholds)
        .where(
          and(
            eq(managedHouseholds.caregiverId, caregiverId),
            eq(managedHouseholds.label, canonicalItemName(label)),
          ),
        )
        .run().changes > 0
    );
  }
}

export interface PantryItemInput {
  name: string;
  category?: string | undefined;
  unit: string;
  quantityTenths: number;
  thresholdTenths: number;
  restockTenths: number;
  lastSpinId?: string | undefined;
}

export interface NewJob {
  id: string;
  userId: string;
  kind: string;
  runAtMinute: number;
  weekdayMask: number;
  nextRunAt: number;
  enabled?: boolean;
  config?: unknown;
}

/** One shelf per name per household — see `upsertPantryItem`. */
export function canonicalItemName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}
