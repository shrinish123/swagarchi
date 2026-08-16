import { withActor } from '../actor-scope.js';
import type { AgentTurn, TurnInput } from '../agent.js';
import type { JobRow, OrderRow, PantryItemRow } from '../db/schema.js';
import type { IdentitySecrets } from '../db/identity.js';
import { openPhone } from '../db/identity.js';
import type { ProposedAction } from '../proposal.js';
import { nextRunAfter } from '../schedule.js';
import type { TrajectoryRecorder } from '../trajectory.js';
import { COPY } from '../whatsapp/copy.js';
import { confirmButtonId, rejectButtonId } from '../whatsapp/router.js';
import type { ServiceWindowSender } from '../whatsapp/sender.js';
import { jobConfig } from './plan.js';
import type { TriggerContext, TriggerHandler } from './plan.js';
import { advanceRotation, TIFFIN_TRIGGER_KIND } from './tiffin.js';

/**
 * The trigger engine: the clock as an input, on the same rails as chat.
 *
 * The load-bearing decision here is what this module is **not** allowed to do.
 * It does not place orders, and it does not confirm them. It builds a brief,
 * runs a headless agent turn, and sends the same confirmation card the chat
 * path sends — carrying the same proposal id, answered by the same
 * `InboundRouter`, executed by the same `OrderExecutor`.
 *
 * So a pantry proposal confirmed at 9am and a chat proposal confirmed at 9pm
 * travel one code path from the tap onwards. That was the reason the executor
 * was pulled out of the WhatsApp adapter before any of this existed (ADR 0008);
 * this is the module that had to exist for that to have been worth doing.
 *
 * Everything below the claim runs inside `withActor`, so the observability rows
 * a trigger produces are attributed exactly like a reply's.
 */

export interface TriggerStore {
  job(id: string): JobRow | undefined;
  dueJobs(now: number): JobRow[];
  claimJob(id: string, now: number, staleAfterMs?: number): boolean;
  releaseJob(id: string, result: { nextRunAt: number; outcome: string; ranAt?: number }): void;
  putJob(job: {
    id: string;
    userId: string;
    kind: string;
    runAtMinute: number;
    weekdayMask: number;
    nextRunAt: number;
    enabled?: boolean;
    config?: unknown;
  }): void;
  user(id: string): { phoneSealed: string; defaultAddressId: string | null } | undefined;
  withinServiceWindow(id: string, windowMs?: number): boolean;
  pantryFor(userId: string): PantryItemRow[];
  lowStock(userId: string): PantryItemRow[];
  ordersFor(userId: string, limit?: number): OrderRow[];
  recordMessage(entry: {
    userId: string;
    direction: 'in' | 'out';
    kind: 'text' | 'interactive' | 'template';
    body: string;
    providerId?: string | undefined;
  }): void;
}

/** What the engine needs from an agent. Structural, so tests stay light. */
export interface TriggerAgent {
  turn(input: TurnInput): Promise<AgentTurn>;
}

export interface TriggerEngineOptions {
  store: TriggerStore;
  /**
   * The agent for a given job kind.
   *
   * A function rather than one agent, because each trigger runs on its own
   * narrowed tool surface — a grocery restock has no business holding Food
   * tools, and a headless run has nobody to stop it misusing them. See
   * `surfaces.ts`. Returning undefined fails the run loudly rather than
   * quietly falling back to a wider surface.
   */
  agentFor: (kind: string) => TriggerAgent | undefined;
  sender: ServiceWindowSender;
  /** Needed to unseal the phone number — triggers are the reason it is stored. */
  secrets: IdentitySecrets;
  handlers?: readonly TriggerHandler[];
  recorder?: TrajectoryRecorder | undefined;
  now?: (() => number) | undefined;
  log?: ((line: string) => void) | undefined;
  onError?: ((err: unknown) => void) | undefined;
}

/** What one job run did. Returned for tests and logged in production. */
export type RunOutcome =
  | { status: 'skipped'; reason: string }
  | { status: 'proposed'; proposalId: string }
  | { status: 'nudged' }
  | { status: 'suppressed'; reason: string }
  | { status: 'no-proposal'; reason: string }
  | { status: 'failed'; reason: string };

export class TriggerEngine {
  private readonly handlers: Map<string, TriggerHandler>;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: TriggerEngineOptions) {
    this.handlers = new Map((options.handlers ?? []).map((h) => [h.kind, h]));
    this.now = options.now ?? Date.now;
  }

  /** Poll for due jobs. Idempotent — a second start is ignored. */
  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => this.options.onError?.(err));
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Run every job whose slot has arrived. Safe to call directly in tests. */
  async tick(): Promise<RunOutcome[]> {
    const now = this.now();
    const due = this.options.store.dueJobs(now);
    const outcomes: RunOutcome[] = [];
    // Sequentially: two triggers for one household racing to build a cart
    // would fight over the same server-side cart, and the second would propose
    // whatever the first left behind.
    for (const job of due) {
      outcomes.push(await this.runJob(job, now));
    }
    return outcomes;
  }

  async runJob(job: JobRow, now = this.now()): Promise<RunOutcome> {
    const { store } = this.options;

    // The claim is the double-fire defence. Everything after it is ours alone.
    if (!store.claimJob(job.id, now)) {
      return { status: 'skipped', reason: 'already claimed by another run' };
    }

    let outcome: RunOutcome;
    try {
      outcome = await withActor(job.userId, () => this.execute(job, now));
    } catch (err) {
      this.options.onError?.(err);
      outcome = { status: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }

    // Arm the next slot whatever happened. A job that failed today should still
    // run tomorrow; a job that silently stopped rescheduling is the worst
    // outcome here, because nothing surfaces it until someone goes hungry.
    const nextRunAt = nextRunAfter(
      { runAtMinute: job.runAtMinute, weekdayMask: job.weekdayMask },
      now,
    );
    store.releaseJob(job.id, { nextRunAt, outcome: describe(outcome), ranAt: now });

    this.options.log?.(
      JSON.stringify({
        ts: new Date(now).toISOString(),
        event: 'trigger_run',
        kind: job.kind,
        outcome: describe(outcome),
        next_run_at: new Date(nextRunAt).toISOString(),
      }),
    );
    return outcome;
  }

  private async execute(job: JobRow, now: number): Promise<RunOutcome> {
    const { store, sender } = this.options;

    const handler = this.handlers.get(job.kind);
    if (!handler) return { status: 'failed', reason: `no handler for kind ${job.kind}` };

    const agent = this.options.agentFor(job.kind);
    if (!agent) return { status: 'failed', reason: `no agent surface for kind ${job.kind}` };

    const user = store.user(job.userId);
    if (!user) return { status: 'failed', reason: 'user row is missing' };

    const context: TriggerContext = {
      job,
      userId: job.userId,
      now,
      pantry: store.pantryFor(job.userId),
      lowStock: store.lowStock(job.userId),
      recentOrders: store.ordersFor(job.userId, 20),
      defaultAddressId: user.defaultAddressId ?? undefined,
    };

    const plan = handler.plan(context);
    if (plan.kind === 'skip') return { status: 'skipped', reason: plan.reason };

    const phone = openPhone(user.phoneSealed, this.options.secrets);
    const inWindow = store.withinServiceWindow(job.userId);

    // Outside the window we cannot send buttons at all (see ServiceWindowSender),
    // so we do not build a cart or mint a proposal either. Both would have gone
    // stale before the household could answer.
    if (!inWindow) {
      const result = await sender.notify(phone, false, {
        body: COPY.triggerNudge(plan.nudge),
        templateParams: [plan.nudge],
      });
      if (result.kind === 'suppressed') return { status: 'suppressed', reason: result.reason };
      store.recordMessage({
        userId: job.userId,
        direction: 'out',
        kind: 'template',
        body: COPY.triggerNudge(plan.nudge),
      });
      return { status: 'nudged' };
    }

    const turn = await agent.turn({ actorId: job.userId, text: plan.brief });

    if (turn.outcome !== 'proposal' || !turn.proposal) {
      // The agent could not build a cart worth proposing. Tell the household
      // what it was trying to do rather than staying silent — a trigger that
      // fails quietly is indistinguishable from one that never fired.
      const body = turn.text.trim() || COPY.triggerFoundNothing(plan.nudge);
      await sender.notify(phone, true, { body });
      store.recordMessage({ userId: job.userId, direction: 'out', kind: 'text', body });
      return { status: 'no-proposal', reason: turn.outcome };
    }

    await this.sendCard(job.userId, phone, turn.proposal, turn.text);

    if (job.kind === TIFFIN_TRIGGER_KIND) {
      // Only advance once something actually went out, so a shut restaurant
      // does not cost the cuisine its turn in the rotation.
      this.persistConfig(job, advanceRotation(jobConfig(job)));
    }

    this.options.recorder?.record({
      kind: 'message',
      direction: 'out',
      text: `[trigger:${job.kind}] ${turn.proposal.summary}`,
    });
    return { status: 'proposed', proposalId: turn.proposal.id };
  }

  private async sendCard(
    userId: string,
    phone: string,
    proposal: ProposedAction,
    preamble: string,
  ): Promise<void> {
    const { sender, store } = this.options;

    if (preamble.trim()) {
      await sender.notify(phone, true, { body: preamble });
      store.recordMessage({ userId, direction: 'out', kind: 'text', body: preamble });
    }

    const body = COPY.confirmCard(proposal);
    await sender.notify(phone, true, {
      body,
      buttons: [
        { id: confirmButtonId(proposal.id), title: COPY.confirmButton },
        { id: rejectButtonId(proposal.id), title: COPY.rejectButton },
      ],
    });
    store.recordMessage({ userId, direction: 'out', kind: 'interactive', body });
  }

  private persistConfig(job: JobRow, config: Record<string, unknown>): void {
    this.options.store.putJob({
      id: job.id,
      userId: job.userId,
      kind: job.kind,
      runAtMinute: job.runAtMinute,
      weekdayMask: job.weekdayMask,
      nextRunAt: job.nextRunAt,
      enabled: job.enabled === 1,
      config,
    });
  }
}

function describe(outcome: RunOutcome): string {
  switch (outcome.status) {
    case 'skipped':
      return `skipped: ${outcome.reason}`;
    case 'proposed':
      return 'proposed';
    case 'nudged':
      return 'nudged';
    case 'suppressed':
      return `suppressed: ${outcome.reason}`;
    case 'no-proposal':
      return `no proposal: ${outcome.reason}`;
    case 'failed':
      return `failed: ${outcome.reason}`;
  }
}
