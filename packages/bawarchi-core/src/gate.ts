import { randomUUID } from 'node:crypto';
import type { Assent } from './assent.js';
import { hashCart, isExpired } from './proposal.js';
import type { CartSnapshot, ProposedAction } from './proposal.js';
import { MemoryProposalStore } from './proposal-store.js';
import type { ProposalPatch, ProposalStore } from './proposal-store.js';

/**
 * The confirmation gate.
 *
 * The product's one inviolable rule: no order is placed without an explicit
 * human yes. That rule cannot live in a system prompt — an LLM under pressure
 * will talk itself past any instruction, and the failure costs a real person
 * real money. So it lives here, as the only code path to a mutating call.
 *
 * Three properties make it hold:
 *
 *   1. **A token cannot be forged.** `ConfirmationToken` carries a private
 *      symbol only this module can attach, so no amount of object-shaped
 *      guessing produces one. The model can *ask* for a token; it cannot
 *      manufacture one.
 *   2. **A token is minted only by human assent.** `confirm()` takes an
 *      `Assent`, and rejects anything that is not unambiguously affirmative.
 *      The agent loop never calls it — the inbound-message handler does.
 *   3. **The gate re-reads the cart itself.** It does not trust a hash handed
 *      to it. Between "may I?" and "doing it" the user may have edited the
 *      cart in the Swiggy app, an item may have gone out of stock, or a price
 *      may have moved. The gate fetches current state and refuses on drift.
 */

/** Attached only inside this module. Its absence is what makes forgery fail. */
const TOKEN_BRAND: unique symbol = Symbol('bawarchi.confirmation');

export interface ConfirmationToken {
  readonly [TOKEN_BRAND]: true;
  readonly id: string;
  readonly proposalId: string;
  /** The cart as it stood when the human said yes. */
  readonly cartHash: string;
  readonly confirmedAt: number;
  readonly expiresAt: number;
  /** Who confirmed. Recorded so the audit answers "who authorised this". */
  readonly actorId: string;
  /** What the human actually did — kept for the audit trail. */
  readonly evidence: string;
  readonly via: 'button' | 'text';
}

export type ConfirmResult =
  | { ok: true; token: ConfirmationToken }
  | { ok: false; reason: ConfirmRefusal; detail: string };

export type ConfirmRefusal =
  | 'not-affirmative'
  | 'unknown-proposal'
  | 'proposal-expired'
  | 'already-confirmed'
  | 'not-pending'
  /** Someone other than the person the proposal was shown to said yes. */
  | 'wrong-actor';

export type ExecuteResult<T> =
  | { status: 'executed'; value: T }
  /** The cart moved after the yes. Re-propose; do NOT execute. */
  | { status: 'stale'; expectedHash: string; actualHash: string }
  | { status: 'refused'; reason: ExecuteRefusal; detail: string };

export type ExecuteRefusal =
  | 'token-spent'
  | 'token-expired'
  | 'unknown-proposal'
  | 'proposal-not-confirmed'
  | 'cart-unavailable';

export interface AuditEntry {
  at: number;
  event: 'proposed' | 'confirmed' | 'rejected' | 'executed' | 'stale' | 'refused';
  proposalId: string;
  detail?: string;
  /**
   * Structured on purpose. `detail` is prose for a human reading the log; a
   * consumer that needs to know *who* confirmed should not have to parse it.
   */
  actorId?: string;
  via?: 'button' | 'text';
}

export interface GateOptions {
  now?: () => number;
  /**
   * How long a confirmation stays good. Short on purpose: consent is to a
   * specific cart at a specific moment, not an open mandate.
   */
  tokenTtlMs?: number;
  onAudit?: (entry: AuditEntry) => void;
  /**
   * Where proposals live. Defaults to memory; pass a `SqliteProposalStore` so a
   * confirmation tapped after a restart still finds something to confirm.
   *
   * Must be synchronous — see the note on `ProposalStore`.
   */
  store?: ProposalStore;
}

const DEFAULT_TOKEN_TTL_MS = 5 * 60 * 1000;

export class ConfirmationGate {
  private readonly proposals: ProposalStore;
  /**
   * Token id → token. Removed on use, which is what makes it single-use.
   *
   * Deliberately **not** persisted. A token is minted and spent inside one
   * webhook handler, so durability buys nothing — while a token that outlived
   * the process would be a bearer credential sitting in a table, and a crash
   * mid-execute would leave it spendable. In memory it dies with the process,
   * which is the failure direction we want.
   */
  private readonly liveTokens = new Map<string, ConfirmationToken>();
  private readonly audit: AuditEntry[] = [];
  private readonly now: () => number;
  private readonly tokenTtlMs: number;
  private readonly onAudit: ((entry: AuditEntry) => void) | undefined;

  constructor(options: GateOptions = {}) {
    this.now = options.now ?? Date.now;
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    this.onAudit = options.onAudit;
    this.proposals = options.store ?? new MemoryProposalStore();
  }

  /** Register a proposal that has been shown to the user. */
  propose(proposal: ProposedAction): ProposedAction {
    this.proposals.put(proposal);
    this.record({ at: this.now(), event: 'proposed', proposalId: proposal.id });
    return proposal;
  }

  get(proposalId: string): ProposedAction | undefined {
    return this.proposals.get(proposalId);
  }

  get auditLog(): readonly AuditEntry[] {
    return this.audit;
  }

  /**
   * Mint a token from a human's assent.
   *
   * Called by the inbound-message handler, never by the agent loop. That
   * separation is the point: the thing that decides is the human, the thing
   * that acts is the executor, and the model sits outside both.
   */
  confirm(proposalId: string, assent: Assent, actorId: string): ConfirmResult {
    const now = this.now();
    const proposal = this.proposals.get(proposalId);

    if (!proposal) {
      return { ok: false, reason: 'unknown-proposal', detail: proposalId };
    }
    // Checked before assent, so a stranger's "yes" is never even parsed as
    // consent to somebody else's order.
    if (proposal.actorId !== actorId) {
      this.record({
        at: now,
        event: 'refused',
        proposalId,
        detail: `wrong-actor: ${actorId}`,
      });
      return { ok: false, reason: 'wrong-actor', detail: actorId };
    }
    if (assent.kind !== 'affirmative') {
      if (assent.kind === 'negative') {
        this.transition(proposal, { status: 'rejected' });
        this.record({ at: now, event: 'rejected', proposalId, detail: assent.evidence });
      }
      return {
        ok: false,
        reason: 'not-affirmative',
        // Ambiguity lands here too, deliberately. The caller asks again.
        detail: `assent was ${assent.kind}`,
      };
    }
    if (proposal.status === 'confirmed') {
      return { ok: false, reason: 'already-confirmed', detail: proposalId };
    }
    if (proposal.status !== 'pending') {
      return { ok: false, reason: 'not-pending', detail: proposal.status };
    }
    if (isExpired(proposal, now)) {
      this.transition(proposal, { status: 'expired' });
      return { ok: false, reason: 'proposal-expired', detail: proposalId };
    }

    // The status checks above are for the *reason* given back to the household;
    // they are not what makes this safe. The transition itself is one
    // indivisible step that only fires while the proposal is still pending, so
    // a second tap arriving in the same moment gets nothing back and is refused
    // rather than minting a second token for the same cart.
    const claimed = this.proposals.confirmPending(proposalId, {
      status: 'confirmed',
      confirmedAt: now,
      confirmedVia: assent.via,
    });
    if (!claimed) {
      this.record({
        at: now,
        event: 'refused',
        proposalId,
        detail: 'lost-confirm-race',
        actorId,
      });
      return { ok: false, reason: 'already-confirmed', detail: proposalId };
    }

    const token: ConfirmationToken = {
      [TOKEN_BRAND]: true,
      id: randomUUID(),
      proposalId,
      cartHash: proposal.cartHash,
      confirmedAt: now,
      expiresAt: now + this.tokenTtlMs,
      actorId,
      evidence: assent.evidence,
      via: assent.via,
    };

    // `confirmPending` already wrote the row; keep the in-memory copy in step.
    proposal.status = 'confirmed';
    this.liveTokens.set(token.id, token);
    this.record({
      at: now,
      event: 'confirmed',
      proposalId,
      detail: `${actorId} via ${assent.via}: ${assent.evidence}`,
      actorId,
      via: assent.via,
    });
    return { ok: true, token };
  }

  /**
   * Execute a confirmed action.
   *
   * `readCart` is called by the gate, not the caller, so nobody can pass a
   * stale snapshot. `perform` runs only if the freshly-read cart still hashes
   * to what the human agreed to.
   */
  async execute<T>(
    token: ConfirmationToken,
    readCart: () => Promise<CartSnapshot | undefined>,
    perform: () => Promise<T>,
  ): Promise<ExecuteResult<T>> {
    const now = this.now();

    // Read-and-delete, with no suspension point between them. That gap is the
    // whole hazard: two taps in the same tick both reach here, and if either
    // can read a live token before the other deletes it, both place the order.
    // (An `await` *before* the read is harmless — the resumptions are ordered,
    // so the first one still reads and deletes in one uninterrupted slice. It
    // is specifically the read→delete gap that must stay closed, which is why
    // `ProposalStore` is a synchronous interface.)
    const live = this.liveTokens.get(token.id);
    if (!live) {
      this.record({
        at: now,
        event: 'refused',
        proposalId: token.proposalId,
        detail: 'token-spent',
      });
      return { status: 'refused', reason: 'token-spent', detail: token.id };
    }
    this.liveTokens.delete(token.id);

    if (now >= token.expiresAt) {
      return { status: 'refused', reason: 'token-expired', detail: token.id };
    }

    const proposal = this.proposals.get(token.proposalId);
    if (!proposal) {
      return { status: 'refused', reason: 'unknown-proposal', detail: token.proposalId };
    }
    if (proposal.status !== 'confirmed') {
      return { status: 'refused', reason: 'proposal-not-confirmed', detail: proposal.status };
    }

    const current = await readCart();
    if (!current) {
      // Could not read the cart, so we cannot know it is unchanged. Refusing
      // is the only safe answer; placing blind is how carts get ordered twice
      // or with the wrong contents.
      this.record({
        at: now,
        event: 'refused',
        proposalId: proposal.id,
        detail: 'cart-unavailable',
      });
      return { status: 'refused', reason: 'cart-unavailable', detail: proposal.id };
    }

    const actualHash = hashCart(current);
    if (actualHash !== token.cartHash) {
      // The user edited in the Swiggy app, or stock or price moved. Their yes
      // was to a different cart, so it does not carry.
      this.transition(proposal, { status: 'stale' });
      this.record({
        at: now,
        event: 'stale',
        proposalId: proposal.id,
        detail: `${token.cartHash} -> ${actualHash}`,
      });
      return { status: 'stale', expectedHash: token.cartHash, actualHash };
    }

    const value = await perform();
    this.transition(proposal, { status: 'executed', executedAt: this.now() });
    this.record({ at: now, event: 'executed', proposalId: proposal.id });
    return { status: 'executed', value };
  }

  /** Sweep expired proposals. Safe to call on a timer. */
  expireStale(): number {
    const now = this.now();
    let expired = 0;
    for (const proposal of this.proposals.pending()) {
      if (isExpired(proposal, now)) {
        this.transition(proposal, { status: 'expired' });
        expired += 1;
      }
    }
    for (const [id, token] of this.liveTokens) {
      if (now >= token.expiresAt) this.liveTokens.delete(id);
    }
    return expired;
  }

  /**
   * Move a proposal's status, in the store and on the caller's copy.
   *
   * Both, because a caller holding the object it passed to `propose()` should
   * see the transition, and a caller that re-reads should see it too. Writing
   * only the object was the bug this method exists to prevent — with a
   * persistent store, a bare `proposal.status = ...` updates nothing.
   */
  private transition(proposal: ProposedAction, patch: ProposalPatch): void {
    proposal.status = patch.status;
    this.proposals.update(proposal.id, patch);
  }

  private record(entry: AuditEntry): void {
    this.audit.push(entry);
    this.onAudit?.(entry);
  }
}

/**
 * True only for a token this gate minted.
 *
 * Exported for defence in depth at call sites that receive a token from
 * further away — the brand check cannot be satisfied by a plain object,
 * however carefully shaped.
 */
export function isConfirmationToken(value: unknown): value is ConfirmationToken {
  return typeof value === 'object' && value !== null && TOKEN_BRAND in value;
}
