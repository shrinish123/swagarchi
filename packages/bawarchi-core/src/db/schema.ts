import { bigint, index, integer, pgTable, serial, text, uniqueIndex } from 'drizzle-orm/pg-core';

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
 * Money is paise everywhere, as integers — floats have no business in a payment
 * path. Pantry quantities follow the same rule in tenths of a unit: half a
 * litre is 5, not 0.5.
 *
 * **Timestamps are `bigint`, and that is not a style preference.** They are
 * epoch milliseconds, so today's values sit around 1.79e12 while Postgres
 * `integer` stops at 2.15e9. SQLite hid this because its INTEGER is 64-bit
 * whatever you call it; on Postgres an `integer` column would have rejected
 * every row ever written. Money stays `integer`: ₹21 million in paise is still
 * inside int4, and no cart is going there.
 */

export const users = pgTable('users', {
  /** Peppered SHA-256 of the normalised phone number. See `userKey()`. */
  id: text('id').primaryKey(),
  /** AES-256-GCM. Opened only when handing the number to the sender. */
  phoneSealed: text('phone_sealed').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  lastSeenAt: bigint('last_seen_at', { mode: 'number' }).notNull(),
  /**
   * Meta's 24-hour rule: free-form replies are allowed only within 24h of the
   * user's last inbound message. Stored so a proactive trigger can tell whether
   * it may speak freely or needs an approved template.
   */
  lastInboundAt: bigint('last_inbound_at', { mode: 'number' }),
  /** Preferred delivery address id, as chosen by the user. Not an address. */
  defaultAddressId: text('default_address_id'),
});

export const proposals = pgTable(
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
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
    confirmedAt: bigint('confirmed_at', { mode: 'number' }),
    /** 'button' | 'text' — how the human said yes. */
    confirmedVia: text('confirmed_via'),
    executedAt: bigint('executed_at', { mode: 'number' }),
  },
  (table) => [
    index('proposals_user_idx').on(table.userId),
    // Expiry sweeps scan pending rows by deadline.
    index('proposals_status_expiry_idx').on(table.status, table.expiresAt),
  ],
);

export const orders = pgTable(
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
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    /** Set when a human has looked at an `indeterminate` row and resolved it. */
    reconciledAt: bigint('reconciled_at', { mode: 'number' }),
  },
  (table) => [
    index('orders_user_idx').on(table.userId),
    index('orders_proposal_idx').on(table.proposalId),
    // The queue a human works: placements we could not confirm either way.
    index('orders_outcome_idx').on(table.outcome, table.reconciledAt),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: serial('id').primaryKey(),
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
    at: bigint('at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('messages_user_at_idx').on(table.userId, table.at),
    index('messages_provider_idx').on(table.providerId),
  ],
);

export const toolCalls = pgTable(
  'tool_calls',
  {
    id: serial('id').primaryKey(),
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
    at: bigint('at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('tool_calls_user_at_idx').on(table.userId, table.at),
    index('tool_calls_status_idx').on(table.status, table.at),
  ],
);

/**
 * The pantry manifest — what the household keeps, and how low is too low.
 *
 * Quantities are **tenths of a unit**, as integers, for the same reason money
 * is paise: "half a litre of milk" is 5, and no float ever enters a comparison
 * that decides whether to spend someone's money.
 *
 * No unit conversion is attempted anywhere. `unit` is a display string the user
 * chose, and a threshold is only ever compared against a quantity in the same
 * row. Converting packets to kilograms is a guess, and a guess here silently
 * reorders the wrong amount.
 */
export const pantryItems = pgTable(
  'pantry_items',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    /** Lowercased on write. The dedupe key within a household. */
    name: text('name').notNull(),
    /** Free text — 'dairy', 'staples'. Groups the restock list for reading. */
    category: text('category'),
    /** 'l', 'kg', 'packet', 'dozen'. Display only. */
    unit: text('unit').notNull(),
    quantityTenths: integer('quantity_tenths').notNull(),
    /** At or below this, the item joins the restock proposal. */
    thresholdTenths: integer('threshold_tenths').notNull(),
    /** How much to buy back up to. Kept separate so a top-up isn't a guess. */
    restockTenths: integer('restock_tenths').notNull(),
    /**
     * Instamart product id from the last successful restock. A hint for search,
     * never a substitute for it — stock and price move, and the id may have
     * stopped being orderable since.
     */
    lastSpinId: text('last_spin_id'),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('pantry_user_idx').on(table.userId),
    // One row per item per household. Two "milk" rows would each restock.
    uniqueIndex('pantry_user_name_idx').on(table.userId, table.name),
  ],
);

/**
 * Scheduled triggers.
 *
 * Schedules are stored as a local wall-clock minute plus a weekday bitmask
 * rather than a cron string: every trigger this product has is "weekdays at
 * 12:15" shaped, and a parsed cron expression would be a dependency and a
 * parser for expressiveness nobody needs. `nextRunAt` is computed from the two
 * and stored, so the due query stays a single indexed comparison.
 *
 * `claimedAt` is what stops a job firing twice. Claiming is an atomic
 * `UPDATE … WHERE id = ? AND claimed_at IS NULL`; a second claimant sees zero
 * changed rows and moves on. That matters more here than anywhere else in the
 * schema, because a double-fired trigger is a second confirmation card for an
 * order the household already has coming.
 */
export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    /** 'pantry_check' | 'tiffin' */
    kind: text('kind').notNull(),
    /** Minutes past local midnight, Asia/Kolkata. 12:15 is 735. */
    runAtMinute: integer('run_at_minute').notNull(),
    /** Bitmask, Sunday = bit 0. Weekdays are 0b0111110 = 62. */
    weekdayMask: integer('weekday_mask').notNull(),
    /** 0 or 1. A disabled job keeps its config so it can be switched back on. */
    enabled: integer('enabled').notNull(),
    /** Per-kind settings as JSON — price cap, address id, cuisine rotation. */
    configJson: text('config_json'),
    nextRunAt: bigint('next_run_at', { mode: 'number' }).notNull(),
    lastRunAt: bigint('last_run_at', { mode: 'number' }),
    /** Non-null while a run is in flight. See the note above. */
    claimedAt: bigint('claimed_at', { mode: 'number' }),
    /** Why the last run produced nothing, when it produced nothing. */
    lastOutcome: text('last_outcome'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('jobs_user_idx').on(table.userId),
    // The scheduler's only hot query: what is due and not already running.
    index('jobs_due_idx').on(table.enabled, table.nextRunAt),
  ],
);

/**
 * Households somebody else orders for.
 *
 * Elder-care mode: a daughter in Bangalore keeps her parents in Chennai fed.
 * The row is deliberately thin — a label and an address id — because the safety
 * story is not in this table, it is in what the table does **not** contain.
 *
 * There is no dependent user row, no dependent phone number, and no way for the
 * dependent to confirm anything. A proposal for a managed household is bound to
 * the **caregiver's** `actorId`, so the existing gate already refuses anyone
 * else's yes and the existing executor already charges the caregiver. Elder-care
 * is therefore an addressing feature sitting on top of machinery that was
 * already correct, rather than a second permission model.
 *
 * The label is the household's own word for the place — "amma", "mum and dad".
 * It is shown on every card so a misdirected order is visible before it is
 * confirmed, not after it arrives 300km away.
 */
export const managedHouseholds = pgTable(
  'managed_households',
  {
    id: text('id').primaryKey(),
    /** The person who orders, confirms, and pays. Always the hashed caregiver. */
    caregiverId: text('caregiver_id').notNull(),
    /** What the caregiver calls them. Lowercased for lookup. */
    label: text('label').notNull(),
    /** A Swiggy address id from the caregiver's own account. Never an address. */
    addressId: text('address_id').notNull(),
    /** Optional note the agent sees — "no chilli", "leave at the gate". */
    note: text('note'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('managed_caregiver_idx').on(table.caregiverId),
    uniqueIndex('managed_caregiver_label_idx').on(table.caregiverId, table.label),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type ProposalRow = typeof proposals.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type ToolCallRow = typeof toolCalls.$inferSelect;
export type PantryItemRow = typeof pantryItems.$inferSelect;
export type JobRow = typeof jobs.$inferSelect;
export type ManagedHouseholdRow = typeof managedHouseholds.$inferSelect;
