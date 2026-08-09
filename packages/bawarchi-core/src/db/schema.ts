import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * What Bawarchi keeps.
 *
 * Two rules shape every table here.
 *
 * **Identity is a hash.** Every `userId` column holds the peppered digest from
 * `identity.ts`, never a phone number. The number itself appears once, sealed,
 * in `users.phoneSealed`.
 *
 * **Swiggy payloads are not stored.** `toolCalls` records that a call happened
 * and how it went — tool, domain, status, duration, session id — and nothing
 * about what came back. That is the observability line the brief draws, and it
 * is also what keeps a database dump from being a pile of somebody's order
 * history and addresses.
 *
 * Money is paise everywhere, as integers. SQLite has no decimal type and
 * floats have no business in a payment path.
 *
 * Pantry manifests and scheduler jobs land with the triggers that need them
 * (Phase 2). An empty table nobody writes to is a schema that drifts.
 */

export const users = sqliteTable('users', {
  /** Peppered SHA-256 of the normalised phone number. See `userKey()`. */
  id: text('id').primaryKey(),
  /** AES-256-GCM. Opened only when handing the number to the sender. */
  phoneSealed: text('phone_sealed').notNull(),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  /**
   * Meta's 24-hour rule: free-form replies are allowed only within 24h of the
   * user's last inbound message. Stored so a proactive trigger can tell whether
   * it may speak freely or needs an approved template.
   */
  lastInboundAt: integer('last_inbound_at'),
  /** Preferred delivery address id, as chosen by the user. Not an address. */
  defaultAddressId: text('default_address_id'),
});

export const proposals = sqliteTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(),
    /** Exactly what the user was shown. The audit trail depends on it. */
    summary: text('summary').notNull(),
    /** Delivery address id as approved. An id, never an address. */
    addressId: text('address_id').notNull(),
    /** `CartSnapshot` as JSON — ids, quantities, and paise. No addresses. */
    cartJson: text('cart_json').notNull(),
    cartHash: text('cart_hash').notNull(),
    totalPaise: integer('total_paise').notNull(),
    status: text('status').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    confirmedAt: integer('confirmed_at'),
    /** 'button' | 'text' — how the human said yes. */
    confirmedVia: text('confirmed_via'),
    executedAt: integer('executed_at'),
  },
  (table) => [
    index('proposals_user_idx').on(table.userId),
    // Expiry sweeps scan pending rows by deadline.
    index('proposals_status_expiry_idx').on(table.status, table.expiresAt),
  ],
);

export const orders = sqliteTable(
  'orders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    proposalId: text('proposal_id').notNull(),
    domain: text('domain').notNull(),
    /**
     * Swiggy's order id — **nullable on purpose**. `placeOrderSafely` can come
     * back `indeterminate`: the call failed, the check could not establish
     * whether the order landed, and we have no id. Modelling that as NOT NULL
     * would force a lie into the row.
     */
    swiggyOrderId: text('swiggy_order_id'),
    /** 'placed' | 'placed-despite-error' | 'not-placed' | 'indeterminate' */
    outcome: text('outcome').notNull(),
    totalPaise: integer('total_paise').notNull(),
    createdAt: integer('created_at').notNull(),
    /** Set when a human has looked at an `indeterminate` row and resolved it. */
    reconciledAt: integer('reconciled_at'),
  },
  (table) => [
    index('orders_user_idx').on(table.userId),
    index('orders_proposal_idx').on(table.proposalId),
    // The queue a human works: placements we could not confirm either way.
    index('orders_outcome_idx').on(table.outcome, table.reconciledAt),
  ],
);

export const messages = sqliteTable(
  'messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: text('user_id').notNull(),
    direction: text('direction').notNull(),
    /** 'text' | 'interactive' | 'template' */
    kind: text('kind').notNull(),
    /**
     * The conversation itself. This is the one place user content is stored,
     * because an agent with no memory of the last message is not an agent.
     * `purgeMessagesBefore` exists so it does not accumulate forever.
     */
    body: text('body').notNull(),
    /** Provider message id, for delivery receipts and de-duplication. */
    providerId: text('provider_id'),
    at: integer('at').notNull(),
  },
  (table) => [
    index('messages_user_at_idx').on(table.userId, table.at),
    index('messages_provider_idx').on(table.providerId),
  ],
);

export const toolCalls = sqliteTable(
  'tool_calls',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: text('user_id').notNull(),
    tool: text('tool').notNull(),
    domain: text('domain').notNull(),
    status: text('status').notNull(),
    durationMs: integer('duration_ms').notNull(),
    attempts: integer('attempts').notNull(),
    /** What Swiggy support traces by. The reason this table exists. */
    sessionId: text('session_id'),
    errorCode: text('error_code'),
    /** Swiggy's diagnostic id from a failure. Quote it in a ticket. */
    reportId: text('report_id'),
    at: integer('at').notNull(),
  },
  (table) => [
    index('tool_calls_user_at_idx').on(table.userId, table.at),
    index('tool_calls_status_idx').on(table.status, table.at),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type ProposalRow = typeof proposals.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type ToolCallRow = typeof toolCalls.$inferSelect;
