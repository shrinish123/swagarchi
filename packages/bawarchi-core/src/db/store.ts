import { and, asc, desc, eq, isNull, lt } from 'drizzle-orm';
import type { CartSnapshot, ProposalStatus, ProposedAction } from '../proposal.js';
import type { ProposalPatch, ProposalStore } from '../proposal-store.js';
import type { BawarchiDb } from './client.js';
import { messages, orders, proposals, toolCalls, users } from './schema.js';
import type { MessageRow, OrderRow, ToolCallRow } from './schema.js';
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
 * Synchronous throughout, because `ConfirmationGate.execute` depends on it —
 * see the note on `ProposalStore`. better-sqlite3 makes that free; an async
 * driver would make it impossible.
 */
export class SqliteProposalStore implements ProposalStore {
  constructor(private readonly db: BawarchiDb) {}

  put(proposal: ProposedAction): void {
    this.db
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
      .run();
  }

  get(id: string): ProposedAction | undefined {
    const row = this.db.select().from(proposals).where(eq(proposals.id, id)).get();
    return row ? hydrate(row) : undefined;
  }

  update(id: string, patch: ProposalPatch): void {
    this.db
      .update(proposals)
      .set({
        status: patch.status,
        ...(patch.confirmedAt !== undefined ? { confirmedAt: patch.confirmedAt } : {}),
        ...(patch.confirmedVia !== undefined ? { confirmedVia: patch.confirmedVia } : {}),
        ...(patch.executedAt !== undefined ? { executedAt: patch.executedAt } : {}),
      })
      .where(eq(proposals.id, id))
      .run();
  }

  pending(): ProposedAction[] {
    return this.db
      .select()
      .from(proposals)
      .where(eq(proposals.status, 'pending'))
      .all()
      .map(hydrate);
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
  rememberUser(phone: string, options: { inbound?: boolean } = {}): string {
    const id = userKey(phone, this.secrets);
    const at = this.now();

    this.db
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
      .run();

    return id;
  }

  user(id: string) {
    return this.db.select().from(users).where(eq(users.id, id)).get();
  }

  setDefaultAddress(id: string, addressId: string): void {
    this.db.update(users).set({ defaultAddressId: addressId }).where(eq(users.id, id)).run();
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
    this.db
      .insert(messages)
      .values({
        userId: entry.userId,
        direction: entry.direction,
        kind: entry.kind,
        body: entry.body,
        ...(entry.providerId !== undefined ? { providerId: entry.providerId } : {}),
        at: this.now(),
      })
      .run();
  }

  /** Oldest first, which is the order a model needs them in. */
  recentMessages(userId: string, limit = 20): MessageRow[] {
    return this.db
      .select()
      .from(messages)
      .where(eq(messages.userId, userId))
      .orderBy(desc(messages.at), desc(messages.id))
      .limit(limit)
      .all()
      .reverse();
  }

  /**
   * True if this provider message id has been seen before.
   *
   * WhatsApp redelivers on any non-2xx, and a redelivered "yes" that gets
   * processed twice is a second order.
   */
  seenProviderMessage(providerId: string): boolean {
    return (
      this.db.select().from(messages).where(eq(messages.providerId, providerId)).get() !== undefined
    );
  }

  /** Retention. Conversation history is kept because the agent needs it, not forever. */
  purgeMessagesBefore(cutoff: number): number {
    return this.db.delete(messages).where(lt(messages.at, cutoff)).run().changes;
  }

  // ─── orders ───────────────────────────────────────────────────────────────

  recordOrder(order: RecordedOrder): void {
    this.db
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
      .run();
  }

  /**
   * Placements we could not establish either way.
   *
   * This is a work queue, not a report. Every row is a household that may or
   * may not have dinner coming, and the only way to close one is for a person
   * to look. Surfacing it is the point of storing `indeterminate` at all.
   */
  unreconciledOrders(): OrderRow[] {
    return this.db
      .select()
      .from(orders)
      .where(and(eq(orders.outcome, 'indeterminate'), isNull(orders.reconciledAt)))
      .orderBy(asc(orders.createdAt))
      .all();
  }

  reconcileOrder(id: string, swiggyOrderId?: string): void {
    this.db
      .update(orders)
      .set({
        reconciledAt: this.now(),
        ...(swiggyOrderId !== undefined ? { swiggyOrderId } : {}),
      })
      .where(eq(orders.id, id))
      .run();
  }

  ordersFor(userId: string, limit = 10): OrderRow[] {
    return this.db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.createdAt))
      .limit(limit)
      .all();
  }

  // ─── observability ────────────────────────────────────────────────────────

  /**
   * One row per Swiggy call. Metadata only — no arguments, no response bodies.
   *
   * Wire it to `SessionOptions.onToolCall` and the required log line
   * (`tool`, `user_id_hash`, `session_id`, `duration_ms`, `status`) is produced
   * by construction rather than by remembering to write it.
   */
  recordToolCall(userId: string, call: RecordedToolCall): void {
    this.db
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
      .run();
  }

  recentToolCalls(userId: string, limit = 50): ToolCallRow[] {
    return this.db
      .select()
      .from(toolCalls)
      .where(eq(toolCalls.userId, userId))
      .orderBy(desc(toolCalls.at))
      .limit(limit)
      .all();
  }
}
