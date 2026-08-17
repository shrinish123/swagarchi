import { withActor } from '../actor-scope.js';
import type { AgentChoices, AgentTurn, TurnInput } from '../agent.js';
import { readButton, readText, CONFIRM_BUTTON_ID, REJECT_BUTTON_ID } from '../assent.js';
import type { Assent } from '../assent.js';
import type { ExecutionOutcome, ExecutorEvent, PaymentChoice } from '../executor.js';
import type { ConfirmationGate, ConfirmationToken } from '../gate.js';
import type { ProposalStore } from '../proposal-store.js';
import type { ProposedAction } from '../proposal.js';
import type { ProviderMessage } from '../provider/types.js';
import { COPY } from './copy.js';
import type { MessageSender } from './sender.js';
import type { InboundMessage } from './webhook.js';

/**
 * The inbound router: the one place a human's message meets the gate.
 *
 * Three jobs, in strict order — dedupe, decide, act:
 *
 *   1. **Dedupe.** WhatsApp redelivers on any non-2xx, and a redelivered
 *      "yes" processed twice is a second order. The provider message id is
 *      checked before anything else runs.
 *   2. **Decide.** A button tap or a bare "yes"/"no" against a pending
 *      proposal is assent and goes to the gate. Everything else is
 *      conversation and goes to the agent. The agent never sees assent; the
 *      gate never sees conversation.
 *   3. **Act.** A minted token goes straight to the executor, and the
 *      outcome — including the mid-flight payment link — is relayed as it
 *      happens.
 *
 * This module is the **only** caller of `gate.confirm()`. That is a load-
 * bearing property, not a convention: the agent physically cannot confirm its
 * own proposal because nothing in its reach mints tokens.
 */

/**
 * A tapped list row, distinguished from a confirmation button.
 *
 * Both arrive on the same interactive channel, so an option id that happened to
 * look like a proposal id would otherwise reach the gate. The prefix makes the
 * two unmixable by construction rather than by hoping ids never collide.
 */
export const CHOICE_PREFIX = 'bawarchi_choice:';

/**
 * Where the household finishes the order.
 *
 * The cart already lives on their Swiggy account — it was built there — so
 * opening Swiggy shows it, and no deep link is needed for one they do not
 * publish anyway.
 *
 * Measured rather than assumed, because the first guesses were wrong:
 * `/checkout` returns **503**, and `/instamart/checkout` returns a 202 SPA
 * shell that renders client-side, so no request from here can tell you what it
 * looks like on a phone. These are the landing pages that actually respond;
 * they are deliberately the shallow ones, since a link that opens the app is
 * worth more than a deeper link that 503s.
 */
const HANDOFF_URLS: Partial<Record<'instamart' | 'food', string>> = {
  // Tested on a phone, from WhatsApp, which is the only test that counts here.
  //
  // Swiggy's apple-app-site-association registers `/instamart/*` to the
  // Instamart app and `/restaurants/*` to the main one, so both of these open
  // the app rather than a browser. Deeper paths do not: `/instamart/cart` is
  // the right page but falls through to WhatsApp's in-app browser, where there
  // is no Swiggy session and the household is shown an *empty* cart — which
  // looks exactly like their basket having vanished. `/instamart/checkout`
  // errors outright.
  //
  // So these stop at the shallow paths that reliably open the app, and the
  // message says where to go from there. One extra tap beats a convincing lie
  // about an empty basket.
  instamart: 'https://www.swiggy.com/instamart',
  food: 'https://www.swiggy.com/restaurants',
};

/** Button ids carry the proposal they answer: `bawarchi_confirm:<proposalId>`. */
export function confirmButtonId(proposalId: string): string {
  return `${CONFIRM_BUTTON_ID}:${proposalId}`;
}

export function rejectButtonId(proposalId: string): string {
  return `${REJECT_BUTTON_ID}:${proposalId}`;
}

function splitButtonId(buttonId: string): { action: string; proposalId: string } | undefined {
  const at = buttonId.indexOf(':');
  if (at <= 0) return undefined;
  return { action: buttonId.slice(0, at), proposalId: buttonId.slice(at + 1) };
}

/**
 * Fan-out for executor events. The executor is built once with a single
 * `onEvent`; the router registers a handler per execution so mid-flight
 * events (the payment link) reach the right conversation.
 */
export class ExecutorEvents {
  private readonly handlers = new Map<string, (event: ExecutorEvent) => void>();

  dispatch(event: ExecutorEvent): void {
    this.handlers.get(event.proposalId)?.(event);
  }

  on(proposalId: string, handler: (event: ExecutorEvent) => void): () => void {
    this.handlers.set(proposalId, handler);
    return () => this.handlers.delete(proposalId);
  }
}

/** What the router needs from the store — structural, so tests stay light. */
export interface RouterStore {
  rememberUser(phone: string, options?: { inbound?: boolean }): string;
  seenProviderMessage(providerId: string): boolean;
  recordMessage(entry: {
    userId: string;
    direction: 'in' | 'out';
    kind: 'text' | 'interactive' | 'template';
    body: string;
    providerId?: string | undefined;
  }): void;
  recentMessages(userId: string, limit?: number): Array<{ direction: string; body: string }>;
}

export interface RouterOptions {
  store: RouterStore;
  proposals: ProposalStore;
  gate: ConfirmationGate;
  agent: { turn(input: TurnInput): Promise<AgentTurn> };
  executor: {
    execute(
      token: ConfirmationToken,
      proposal: ProposedAction,
      payment: PaymentChoice,
    ): Promise<ExecutionOutcome>;
  };
  executorEvents: ExecutorEvents;
  sender: MessageSender;
  payment?: PaymentChoice;
  /** `handoff` (default) ends at a link to Swiggy; `execute` places the order. */
  placement?: 'handoff' | 'execute';
  /** Per-domain handoff URLs. Omit one and the household is told where to look instead. */
  handoffUrls?: Partial<Record<'instamart' | 'food', string>>;
  /** Per-turn context for the agent (local time, address). */
  contextFor?: (userId: string) => string | undefined;
  onError?: (err: unknown) => void;
}

export class InboundRouter {
  /**
   * Provider-neutral history per user, in memory. The durable text log in the
   * store is the fallback after a restart — tool calls are lost, the words are
   * not, and the model rebuilds context from the words.
   */
  private readonly conversations = new Map<string, ProviderMessage[]>();
  private readonly payment: PaymentChoice;
  private readonly placement: 'handoff' | 'execute';
  private readonly handoffUrls: Partial<Record<'instamart' | 'food', string>>;

  constructor(private readonly options: RouterOptions) {
    this.payment = options.payment ?? { method: 'UPI' };
    // Handoff by default. Placing is opt-in, and stays wired because the
    // trigger story eventually needs it — but it is not what a household gets
    // until it can prove an order exists before saying so.
    this.placement = options.placement ?? 'handoff';
    this.handoffUrls = options.handoffUrls ?? HANDOFF_URLS;
  }

  async handle(message: InboundMessage): Promise<void> {
    const { store } = this.options;

    // 1. Dedupe before anything with a side effect.
    if (store.seenProviderMessage(message.providerId)) return;

    const userId = store.rememberUser(message.from, { inbound: true });
    store.recordMessage({
      userId,
      direction: 'in',
      kind: message.kind === 'button' ? 'interactive' : 'text',
      body: message.kind === 'button' ? message.buttonId : message.text,
      providerId: message.providerId,
    });

    // Everything downstream — the agent's tool calls, the executor's placement,
    // the session's observability hook — runs attributed to this household
    // without any of them taking a userId parameter.
    return withActor(userId, async () => {
      try {
        if (message.kind === 'button') {
          // A tapped list row is an answer to a question, not a confirmation.
          // It goes to the agent as ordinary text — the title is what the
          // household actually saw, so that is what the conversation should
          // read back — and it never touches the gate.
          if (message.buttonId.startsWith(CHOICE_PREFIX)) {
            const chosen = message.buttonTitle || message.buttonId.slice(CHOICE_PREFIX.length);
            await this.handleText(userId, message.from, chosen);
            return;
          }
          await this.handleButton(userId, message.from, message.buttonId);
          return;
        }
        await this.handleText(userId, message.from, message.text);
      } catch (err) {
        this.options.onError?.(err);
        await this.say(userId, message.from, COPY.internalError);
      }
    });
  }

  // ─── deciding ─────────────────────────────────────────────────────────────

  private async handleButton(userId: string, phone: string, buttonId: string): Promise<void> {
    const parts = splitButtonId(buttonId);
    // A button we did not mint is never consent — hand it to the agent as
    // text so the conversation can recover instead of dying silently.
    if (!parts) {
      await this.converse(userId, phone, buttonId);
      return;
    }
    const assent = readButton(parts.action);
    if (assent.kind === 'unclear') {
      await this.converse(userId, phone, buttonId);
      return;
    }
    await this.settle(userId, phone, parts.proposalId, assent);
  }

  private async handleText(userId: string, phone: string, text: string): Promise<void> {
    // Text is assent only when there is something pending to assent *to* —
    // "yes" with no card outstanding is conversation, not consent.
    const pending = this.latestPendingFor(userId);
    if (pending) {
      const assent = readText(text);
      if (assent.kind !== 'unclear') {
        await this.settle(userId, phone, pending.id, assent);
        return;
      }
      // Ambiguity is a no, but not a rejection: the proposal stays pending
      // and the agent handles the message. "yes but make it two" lands here.
    }
    await this.converse(userId, phone, text);
  }

  // ─── acting ───────────────────────────────────────────────────────────────

  private async settle(
    userId: string,
    phone: string,
    proposalId: string,
    assent: Assent,
  ): Promise<void> {
    const { gate } = this.options;
    const result = gate.confirm(proposalId, assent, userId);

    if (!result.ok) {
      switch (result.reason) {
        case 'not-affirmative':
          await this.say(userId, phone, COPY.rejected);
          return;
        case 'proposal-expired':
          await this.say(userId, phone, COPY.proposalExpired);
          return;
        case 'already-confirmed':
        case 'not-pending':
          await this.say(userId, phone, COPY.alreadyConfirmed);
          return;
        case 'wrong-actor':
          await this.say(userId, phone, COPY.wrongActor);
          return;
        case 'unknown-proposal':
          await this.say(userId, phone, COPY.proposalExpired);
          return;
      }
    }

    const proposal = gate.get(proposalId);
    if (!proposal) {
      await this.say(userId, phone, COPY.proposalExpired);
      return;
    }

    // Handing off rather than placing.
    //
    // The token has been spent, so this consent cannot be replayed — but what
    // it buys is a link, not a purchase. Bawarchi assembles the basket and
    // Swiggy takes the money, which removes the whole class of failure that put
    // "Order placed — pay the delivery partner in cash" in front of a household
    // whose order did not exist: no payment to misread, no confirm_order to
    // miss, and nothing we can claim about an order we never made.
    if (this.placement === 'handoff') {
      const where = proposal.kind === 'instamart_order' ? 'instamart' : 'food';
      const url = this.handoffUrls[where];
      const body = COPY.handoff(proposal.cart, where, url !== undefined);
      if (url) {
        await this.options.sender.sendCta(phone, body, COPY.handoffButton, url);
      } else {
        await this.options.sender.sendText(phone, body);
      }
      this.options.store.recordMessage({ userId, direction: 'out', kind: 'interactive', body });
      return;
    }

    // Relay mid-flight events — the payment link most of all. A payment the
    // user never sees is a guaranteed timeout.
    const off = this.options.executorEvents.on(proposalId, (event) => {
      if (event.phase.kind === 'payment-link') {
        const minutes = Math.max(1, Math.round(event.phase.order.maxTimeToPollForInMs / 60_000));
        void this.say(userId, phone, COPY.paymentLink(event.phase.order.bridgeUrl, minutes));
      }
    });

    try {
      const outcome = await this.options.executor.execute(result.token, proposal, this.payment);
      await this.say(userId, phone, COPY.outcome(outcome));
    } finally {
      off();
    }
  }

  private async converse(userId: string, phone: string, text: string): Promise<void> {
    const history = this.historyFor(userId);
    const context = this.options.contextFor?.(userId);

    const turn = await this.options.agent.turn({
      actorId: userId,
      text,
      history,
      ...(context !== undefined ? { context } : {}),
    });
    this.conversations.set(userId, turn.messages);

    if (turn.outcome === 'ungrounded') {
      // The agent withheld its own text. Nothing it wrote goes out.
      await this.say(userId, phone, COPY.ungrounded);
      return;
    }

    // A question goes out as the list and nothing else.
    //
    // The model writes filler alongside the tool call — "Waiting for your
    // address choice." — and sending that first put a dead-end sentence in
    // front of the household while the actual question sat behind it. The
    // list's body already carries the question, so the filler is noise.
    if (turn.outcome === 'choices' && turn.choices) {
      await this.sendChoices(userId, phone, turn.choices);
      return;
    }

    if (turn.text) {
      await this.say(userId, phone, turn.text);
    }

    if (turn.outcome === 'proposal' && turn.proposal) {
      await this.sendCard(userId, phone, turn.proposal);
    }
  }

  /**
   * A choice, as a tappable list rather than numbered prose.
   *
   * The row id is prefixed so a tap is distinguishable from a confirmation
   * button — the two arrive on the same interactive channel, and a proposal id
   * colliding with an option id would be the sort of bug that only shows up
   * with real data.
   */
  private async sendChoices(userId: string, phone: string, choices: AgentChoices): Promise<void> {
    await this.options.sender.sendList(
      phone,
      choices.question,
      choices.buttonText,
      choices.options.map((option) => ({
        id: `${CHOICE_PREFIX}${option.id}`,
        title: option.title,
        ...(option.description !== undefined ? { description: option.description } : {}),
      })),
    );
    this.options.store.recordMessage({
      userId,
      direction: 'out',
      kind: 'interactive',
      body: choices.question,
    });
  }

  private async sendCard(userId: string, phone: string, proposal: ProposedAction): Promise<void> {
    const body = COPY.confirmCard(proposal);
    await this.options.sender.sendButtons(phone, body, [
      { id: confirmButtonId(proposal.id), title: COPY.confirmButton },
      { id: rejectButtonId(proposal.id), title: COPY.rejectButton },
    ]);
    this.options.store.recordMessage({
      userId,
      direction: 'out',
      kind: 'interactive',
      body,
    });
  }

  private async say(userId: string, phone: string, body: string): Promise<void> {
    await this.options.sender.sendText(phone, body);
    this.options.store.recordMessage({ userId, direction: 'out', kind: 'text', body });
  }

  // ─── context ──────────────────────────────────────────────────────────────

  private latestPendingFor(userId: string): ProposedAction | undefined {
    const mine = this.options.proposals
      .pending()
      .filter((p) => p.actorId === userId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return mine[0];
  }

  private historyFor(userId: string): ProviderMessage[] {
    const cached = this.conversations.get(userId);
    if (cached) return cached;

    // Cold start: rebuild from the durable text log. Tool calls are gone, which
    // is fine — a rebuilt assistant turn carries no `raw`, so adapters fall
    // back to plain text, and the model re-reads state from the server anyway
    // (carts are never cached).
    const rebuilt: ProviderMessage[] = this.options.store
      .recentMessages(userId, 12)
      .map((m): ProviderMessage =>
        m.direction === 'in'
          ? { role: 'user', text: m.body }
          : { role: 'assistant', text: m.body, toolCalls: [], raw: null },
      );
    // The history must not end on the inbound message we are about to append,
    // and must start with a user turn.
    while (rebuilt.length > 0 && rebuilt[0]!.role !== 'user') rebuilt.shift();
    while (rebuilt.length > 0 && rebuilt[rebuilt.length - 1]!.role === 'user') rebuilt.pop();
    return rebuilt;
  }
}
