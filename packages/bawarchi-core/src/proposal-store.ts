import type { ProposalStatus, ProposedAction } from './proposal.js';

/**
 * Where pending proposals live.
 *
 * The gate started with a `Map`, which is correct until the process restarts —
 * and a WhatsApp agent restarts all the time. The user reads a confirmation
 * card, puts the phone down, taps yes four minutes later, and by then a deploy
 * has happened: with an in-memory map they get "unknown-proposal" and have to
 * start over. Worse, a proposal that vanishes takes its audit trail with it.
 *
 * **Every method here is synchronous, deliberately** — but not for the reason
 * this comment used to give. It claimed the sync requirement protected
 * `execute`'s token read-then-delete. It does not: that pair operates on an
 * in-memory `Map`, and an async *store* cannot interleave between two `Map`
 * calls. The claim was wrong in a dangerous direction, because it invites the
 * conclusion that the store can safely be made async.
 *
 * The real exposure is `confirm`, which does check-then-act **on this store**:
 * it reads a proposal, tests that the status is `pending`, and only then writes
 * `confirmed`. With an `await` anywhere in that sequence, two taps arriving
 * together both read `pending`, both mint a token, and both orders are placed.
 *
 * `confirmPending` exists so the invariant does not depend on synchrony at all.
 * It is one indivisible transition, and an implementation on a real database
 * expresses it as a single conditional statement:
 *
 *     UPDATE proposals SET status = 'confirmed'
 *      WHERE id = $1 AND status = 'pending' RETURNING *
 *
 * Zero rows back means somebody else got there first. That is strictly stronger
 * than the synchronous version, which only ever protected a *single process* —
 * two instances of this service behind one hostname would race today, and the
 * hosting can add a second instance without asking.
 */
export interface ProposalStore {
  put(proposal: ProposedAction): void;
  get(id: string): ProposedAction | undefined;
  update(id: string, patch: ProposalPatch): void;
  /**
   * Move `pending` → `confirmed`, indivisibly.
   *
   * Returns the updated proposal, or undefined if it was not pending — already
   * confirmed, rejected or expired. The caller must not read the status first
   * and decide: that is the race this replaces.
   */
  confirmPending(id: string, patch: ProposalPatch): ProposedAction | undefined;
  /** Every proposal still `pending`. Read by the expiry sweep. */
  pending(): ProposedAction[];
}

export interface ProposalPatch {
  status: ProposalStatus;
  confirmedAt?: number;
  confirmedVia?: 'button' | 'text';
  executedAt?: number;
}

/**
 * The default. Fine for tests and for a single-process run that tolerates
 * losing pending proposals on restart — which is to say, not production.
 */
export class MemoryProposalStore implements ProposalStore {
  private readonly rows = new Map<string, ProposedAction>();

  put(proposal: ProposedAction): void {
    this.rows.set(proposal.id, proposal);
  }

  get(id: string): ProposedAction | undefined {
    return this.rows.get(id);
  }

  update(id: string, patch: ProposalPatch): void {
    const row = this.rows.get(id);
    if (row) row.status = patch.status;
  }

  confirmPending(id: string, patch: ProposalPatch): ProposedAction | undefined {
    const row = this.rows.get(id);
    // Trivially atomic here — no await, single process. The point is that the
    // gate stops depending on that being true.
    if (!row || row.status !== 'pending') return undefined;
    row.status = patch.status;
    return row;
  }

  pending(): ProposedAction[] {
    return [...this.rows.values()].filter((p) => p.status === 'pending');
  }
}
