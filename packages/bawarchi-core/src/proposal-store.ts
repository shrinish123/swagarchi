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
 * **Every method here is synchronous, deliberately.** `ConfirmationGate.execute`
 * reads and deletes its single-use token with no suspension point in between,
 * which is what stops two taps in the same tick from both placing an order. An
 * async store would open exactly that gap. Any implementation that cannot be
 * synchronous does not belong behind this interface — better-sqlite3 can, which
 * is the reason it was chosen over an async driver.
 */
export interface ProposalStore {
  put(proposal: ProposedAction): void;
  get(id: string): ProposedAction | undefined;
  update(id: string, patch: ProposalPatch): void;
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

  pending(): ProposedAction[] {
    return [...this.rows.values()].filter((p) => p.status === 'pending');
  }
}
