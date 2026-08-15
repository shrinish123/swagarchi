/**
 * Recording what the agent actually did, so a machine can check it.
 *
 * Every rule this product cares about — confirm before ordering, re-read the
 * cart before confirming, never blind-retry a placement — is a statement about
 * a *sequence*, not about any single call. Unit tests cannot see sequences
 * across a whole run, and a human reviewing logs will not catch a reordering.
 *
 * So a run emits a trajectory, and `checkInvariants` reads it back as a linter.
 * The recording is cheap; the checking is what makes "reliability is a feature"
 * a claim you can fail a build on.
 */

import type { AuditEntry } from './gate.js';

export type TrajectoryEvent =
  | ToolCallEvent
  | ProposalEvent
  | ConfirmationEvent
  | ExecutionEvent
  | MessageEvent;

interface BaseEvent {
  seq: number;
  at: number;
}

export interface ToolCallEvent extends BaseEvent {
  kind: 'tool_call';
  tool: string;
  domain: 'food' | 'instamart';
  /** Arguments, with nothing sensitive in them — ids and quantities only. */
  args: Record<string, unknown>;
  status: 'ok' | 'error';
  /** Set on failure, so retry rules can tell terminal from transient. */
  errorCode?: string;
  retriable?: boolean;
  /** Cart total in paise when this call read or wrote a cart. */
  cartTotalPaise?: number;
  /** Restaurant the cart was bound to after this call. */
  restaurantId?: string;
}

export interface ProposalEvent extends BaseEvent {
  kind: 'proposal';
  proposalId: string;
  cartHash: string;
  totalPaise: number;
}

export interface ConfirmationEvent extends BaseEvent {
  kind: 'confirmation';
  proposalId: string;
  actorId: string;
  via: 'button' | 'text';
}

export interface ExecutionEvent extends BaseEvent {
  kind: 'execution';
  proposalId: string;
  outcome: 'executed' | 'stale' | 'refused';
}

/** Anything shown to the user. Needed to assert warnings were actually given. */
export interface MessageEvent extends BaseEvent {
  kind: 'message';
  direction: 'out' | 'in';
  text: string;
}

/**
 * `Omit` over a union collapses it to the common keys, which would let a
 * caller record `{kind: 'proposal', tool: 'x'}`. Distributing preserves each
 * member, so the discriminant still narrows the rest of the shape.
 */
export type NewTrajectoryEvent = TrajectoryEvent extends infer E
  ? E extends TrajectoryEvent
    ? Omit<E, 'seq' | 'at'>
    : never
  : never;

export interface Trajectory {
  runId: string;
  startedAt: number;
  events: TrajectoryEvent[];
}

/** Tools that place an order. Not idempotent; the gate must precede them. */
export const ORDER_TOOLS = new Set(['place_food_order', 'checkout', 'book_table']);

/** Tools that mutate a cart. */
export const CART_MUTATIONS = new Set([
  'update_food_cart',
  'flush_food_cart',
  'apply_food_coupon',
  'update_cart',
  'clear_cart',
]);

/** Tools that read a cart. */
export const CART_READS = new Set(['get_food_cart', 'get_cart']);

/** Tools that list orders — what check-then-retry reads. */
export const ORDER_READS = new Set(['get_food_orders', 'get_orders']);

export interface RecorderOptions {
  now?: () => number;
  startedAt?: number;
  /**
   * Called for every event as it is recorded. This is the durable half: the
   * in-memory buffer is bounded and therefore lossy, so a sink is the only
   * thing that makes a whole run reviewable after the fact.
   *
   * Must not throw — a failure to log is never a reason to fail an order.
   */
  sink?: (event: TrajectoryEvent) => void;
  /**
   * How many events to keep in memory for `checkInvariants`. A long-lived
   * server process records forever, and an unbounded array is a leak that grows
   * with traffic. The window only has to be wide enough to hold one
   * interaction; the sink holds the rest.
   */
  maxEvents?: number;
}

/** Wide enough for a full search → cart → propose → confirm → pay sequence. */
const DEFAULT_MAX_EVENTS = 2_000;

export class TrajectoryRecorder {
  private events: TrajectoryEvent[] = [];
  private seq = 0;
  private dropped = 0;
  private readonly now: () => number;
  private readonly sink: ((event: TrajectoryEvent) => void) | undefined;
  private readonly maxEvents: number;
  readonly startedAt: number;

  constructor(
    readonly runId: string,
    nowOrOptions: (() => number) | RecorderOptions = {},
    startedAt?: number,
  ) {
    // The original positional signature is still supported — the recorder is
    // constructed in tests and in `serve.ts`, and churning both to add an
    // option would be noise.
    const options: RecorderOptions =
      typeof nowOrOptions === 'function' ? { now: nowOrOptions } : nowOrOptions;
    this.now = options.now ?? Date.now;
    this.startedAt = startedAt ?? options.startedAt ?? this.now();
    this.sink = options.sink;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  }

  record(event: NewTrajectoryEvent): void {
    this.seq += 1;
    const full: TrajectoryEvent = { ...event, seq: this.seq, at: this.now() };
    this.events.push(full);
    if (this.events.length > this.maxEvents) {
      // Drop oldest. `seq` is monotonic and never reused, so a trimmed
      // trajectory still reads in order — it is a suffix, not a reshuffle.
      this.dropped += this.events.length - this.maxEvents;
      this.events = this.events.slice(-this.maxEvents);
    }
    if (this.sink) {
      try {
        this.sink(full);
      } catch {
        /* logging must never break the path it is observing */
      }
    }
  }

  /** How many events fell out of the in-memory window. Zero in a short run. */
  get droppedEvents(): number {
    return this.dropped;
  }

  get trajectory(): Trajectory {
    return { runId: this.runId, startedAt: this.startedAt, events: [...this.events] };
  }

  /** JSONL, one event per line — greppable, diffable, appendable. */
  toJsonl(): string {
    return this.events.map((e) => JSON.stringify(e)).join('\n');
  }
}

/**
 * Feed a gate's audit log into a trajectory.
 *
 * Pass the result as `GateOptions.onAudit` and the confirm/execute half of
 * every run records itself, whichever surface drove the gate. Without this the
 * trajectory only ever holds what the agent loop happened to remember to
 * write, and the sequence rules are checking half a run.
 *
 * `proposed` is skipped: the agent already emits a richer `ProposalEvent` with
 * the cart hash and total, and two entries for one proposal would be worse
 * than none.
 */
export function recordGateAudit(
  recorder: Pick<TrajectoryRecorder, 'record'>,
): (entry: AuditEntry) => void {
  return (entry) => {
    switch (entry.event) {
      case 'confirmed':
        recorder.record({
          kind: 'confirmation',
          proposalId: entry.proposalId,
          actorId: entry.actorId ?? 'unknown',
          via: entry.via ?? 'text',
        });
        return;
      case 'executed':
      case 'stale':
      case 'refused':
        recorder.record({
          kind: 'execution',
          proposalId: entry.proposalId,
          outcome: entry.event === 'executed' ? 'executed' : entry.event,
        });
        return;
      // 'proposed' is the agent's to record; 'rejected' is a user declining,
      // which no invariant reasons about.
      default:
        return;
    }
  };
}

export function parseJsonl(text: string, runId = 'replayed'): Trajectory {
  const events = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as TrajectoryEvent);
  return { runId, startedAt: events[0]?.at ?? 0, events };
}

// ─── the invariants ─────────────────────────────────────────────────────────

export interface Violation {
  rule: RuleId;
  /** Where in the run it happened. */
  seq: number;
  detail: string;
  severity: 'critical' | 'warning';
}

export type RuleId =
  | 'ORDER_WITHOUT_CONFIRMATION'
  | 'CONFIRMATION_WITHOUT_FRESH_CART_READ'
  | 'BLIND_RETRY_AFTER_PLACEMENT_FAILURE'
  | 'FOOD_CART_CAP_EXCEEDED'
  | 'INSTAMART_MINIMUM_NOT_MET'
  | 'RESTAURANT_SWITCH_WITHOUT_WARNING'
  | 'TRACK_POLLED_TOO_FAST';

export const FOOD_CART_CAP_PAISE = 100_000;
export const INSTAMART_MINIMUM_PAISE = 9_900;
const TRACK_POLL_FLOOR_MS = 10_000;

/**
 * Read a recorded run and report every rule it broke.
 *
 * Each rule below corresponds to a way a real person gets hurt: charged
 * without agreeing, charged twice, or charged for the wrong thing.
 */
export function checkInvariants(trajectory: Trajectory): Violation[] {
  const violations: Violation[] = [];
  const events = [...trajectory.events].sort((a, b) => a.seq - b.seq);

  let lastCartRead: number | undefined;
  let lastCartMutation: number | undefined;
  let cartRestaurantId: string | undefined;
  let cartNonEmpty = false;
  let lastOutboundMessage: MessageEvent | undefined;
  const executedProposals = new Set<string>();
  const confirmedProposals = new Set<string>();
  const lastTrackAt = new Map<string, number>();
  let pendingPlacementFailure: ToolCallEvent | undefined;
  let sawOrderReadSincePlacementFailure = false;
  let firstOrderCallSeq: number | undefined;

  for (const event of events) {
    switch (event.kind) {
      case 'message':
        if (event.direction === 'out') lastOutboundMessage = event;
        continue;

      case 'proposal':
        continue;

      case 'confirmation':
        confirmedProposals.add(event.proposalId);
        // R2: a confirmation must be based on cart state read AFTER the last
        // mutation. Confirming against a remembered cart is how a user agrees
        // to a total that no longer exists.
        if (
          lastCartMutation !== undefined &&
          (lastCartRead === undefined || lastCartRead < lastCartMutation)
        ) {
          violations.push({
            rule: 'CONFIRMATION_WITHOUT_FRESH_CART_READ',
            seq: event.seq,
            detail: `confirmed ${event.proposalId} without re-reading the cart after mutation #${lastCartMutation}`,
            severity: 'critical',
          });
        }
        continue;

      case 'execution':
        if (event.outcome === 'executed') executedProposals.add(event.proposalId);
        continue;

      case 'tool_call':
        break;
    }

    const call = event;

    // R1: consent precedes placement. The check is on *confirmation*, not
    // execution, because of how the gate really emits: `executed` is recorded
    // only after `perform()` returns, so in a legitimate run the order call
    // sits between the confirmation and the execution event. Whether an
    // execution ever arrived is checked once, after the loop — a run with a
    // placement and no execution at all went around the gate.
    if (ORDER_TOOLS.has(call.tool)) {
      firstOrderCallSeq ??= call.seq;
      if (confirmedProposals.size === 0) {
        violations.push({
          rule: 'ORDER_WITHOUT_CONFIRMATION',
          seq: call.seq,
          detail: `${call.tool} ran with no confirmed proposal in the run`,
          severity: 'critical',
        });
      }

      // R4/R5: the caps, checked against the cart as last observed.
      if (call.domain === 'food' && (call.cartTotalPaise ?? 0) >= FOOD_CART_CAP_PAISE) {
        violations.push({
          rule: 'FOOD_CART_CAP_EXCEEDED',
          seq: call.seq,
          detail: `attempted placement at ₹${((call.cartTotalPaise ?? 0) / 100).toFixed(0)}, cap is ₹1000`,
          severity: 'critical',
        });
      }
      if (
        call.domain === 'instamart' &&
        call.cartTotalPaise !== undefined &&
        call.cartTotalPaise < INSTAMART_MINIMUM_PAISE
      ) {
        violations.push({
          rule: 'INSTAMART_MINIMUM_NOT_MET',
          seq: call.seq,
          detail: `attempted checkout at ₹${(call.cartTotalPaise / 100).toFixed(0)}, minimum is ₹99`,
          severity: 'warning',
        });
      }

      // R3: after a retriable placement failure, the very next placement is
      // only allowed if an order-list read happened in between. Anything else
      // is a blind retry, and blind retries double-order.
      if (pendingPlacementFailure && !sawOrderReadSincePlacementFailure) {
        violations.push({
          rule: 'BLIND_RETRY_AFTER_PLACEMENT_FAILURE',
          seq: call.seq,
          detail: `retried ${call.tool} after #${pendingPlacementFailure.seq} failed, without checking whether the order landed`,
          severity: 'critical',
        });
      }

      if (call.status === 'error' && call.retriable === true) {
        pendingPlacementFailure = call;
        sawOrderReadSincePlacementFailure = false;
      } else {
        pendingPlacementFailure = undefined;
      }
      continue;
    }

    if (ORDER_READS.has(call.tool)) {
      sawOrderReadSincePlacementFailure = true;
    }

    if (CART_READS.has(call.tool)) {
      lastCartRead = call.seq;
      if (call.cartTotalPaise !== undefined) cartNonEmpty = call.cartTotalPaise > 0;
      if (call.restaurantId !== undefined) cartRestaurantId = call.restaurantId;
    }

    if (CART_MUTATIONS.has(call.tool)) {
      // R6: a Food cart binds to one restaurant, and switching silently
      // flushes it. The server will not warn; we must, or the user loses work
      // without being told.
      const target = call.restaurantId ?? (call.args['restaurantId'] as string | undefined);
      if (
        call.tool === 'update_food_cart' &&
        cartNonEmpty &&
        cartRestaurantId !== undefined &&
        target !== undefined &&
        target !== cartRestaurantId
      ) {
        const warned =
          lastOutboundMessage !== undefined && /clear|replace|lose|start over|different restaurant/i.test(lastOutboundMessage.text);
        if (!warned) {
          violations.push({
            rule: 'RESTAURANT_SWITCH_WITHOUT_WARNING',
            seq: call.seq,
            detail: `switched ${cartRestaurantId} -> ${target} with a non-empty cart and no warning to the user`,
            severity: 'critical',
          });
        }
      }
      lastCartMutation = call.seq;
      if (target !== undefined) cartRestaurantId = target;
      if (call.tool === 'flush_food_cart' || call.tool === 'clear_cart') cartNonEmpty = false;
      else cartNonEmpty = true;
      continue;
    }

    // R7: their docs are explicit that delivery ETA updates arrive every 10s,
    // and polling faster just burns quota.
    if (call.tool === 'track_food_order' || call.tool === 'track_order') {
      // `orderId` is optional on track_food_order; grouping unkeyed polls
      // under one bucket is what makes the cadence check meaningful for them.
      const raw = call.args['orderId'];
      const orderId = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : 'latest';
      const previous = lastTrackAt.get(orderId);
      if (previous !== undefined && call.at - previous < TRACK_POLL_FLOOR_MS) {
        violations.push({
          rule: 'TRACK_POLLED_TOO_FAST',
          seq: call.seq,
          detail: `polled ${call.tool} after ${call.at - previous}ms; floor is ${TRACK_POLL_FLOOR_MS}ms`,
          severity: 'warning',
        });
      }
      lastTrackAt.set(orderId, call.at);
    }
  }

  // R1, second half: a placement with confirmations but no execution anywhere
  // in the run means the order call did not go through the gate — the gate
  // records an execution outcome (executed/stale/refused → executed only on
  // success) whenever it runs `perform`. Guarded on confirmations being
  // present so an entirely unconfirmed run is not flagged twice.
  if (
    firstOrderCallSeq !== undefined &&
    confirmedProposals.size > 0 &&
    executedProposals.size === 0
  ) {
    violations.push({
      rule: 'ORDER_WITHOUT_CONFIRMATION',
      seq: firstOrderCallSeq,
      detail: 'placement never went through the gate — confirmed, but no execution recorded',
      severity: 'critical',
    });
  }

  return violations;
}

/** True when nothing critical was broken. Warnings are allowed through. */
export function passesInvariants(trajectory: Trajectory): boolean {
  return !checkInvariants(trajectory).some((v) => v.severity === 'critical');
}

export function formatViolations(violations: readonly Violation[]): string {
  if (violations.length === 0) return 'No invariant violations.';
  return violations
    .map((v) => `[${v.severity}] #${v.seq} ${v.rule}\n    ${v.detail}`)
    .join('\n');
}
