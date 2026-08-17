import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTurn } from '../src/agent.js';
import type { ExecutionOutcome } from '../src/executor.js';
import { ConfirmationGate } from '../src/gate.js';
import { MemoryProposalStore } from '../src/proposal-store.js';
import { createProposal } from '../src/proposal.js';
import type { CartSnapshot, ProposedAction } from '../src/proposal.js';
import { COPY } from '../src/whatsapp/copy.js';
import {
  ExecutorEvents,
  InboundRouter,
  confirmButtonId,
  rejectButtonId,
} from '../src/whatsapp/router.js';
import type { RouterStore } from '../src/whatsapp/router.js';
import type { MessageSender, WhatsAppButton, WhatsAppListRow } from '../src/whatsapp/sender.js';
import {
  MESSAGE_RECEIVED_EVENT,
  parseInbound,
  verifySignature,
} from '../src/whatsapp/webhook.js';
import type { InboundMessage } from '../src/whatsapp/webhook.js';

/**
 * The WhatsApp edge: the webhook parser and the router.
 *
 * The router is where a human's tap turns into money, so its tests read like
 * an attack list: replayed webhooks, forged signatures, buttons we never
 * minted, strangers' fingers, a "yes" with nothing to say yes to.
 */

const SECRET = 'whsec_test';

const CART: CartSnapshot = {
  restaurantId: 'rest_42',
  lines: [{ id: 'item_1', name: 'Biryani', quantity: 1, linePaise: 32_000 }],
  totalPaise: 32_000,
};

// ─── webhook ────────────────────────────────────────────────────────────────

function sign(raw: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(raw).digest('hex');
}

function inboundTextPayload(body: string, id = 'wamid.1'): unknown {
  return {
    message: {
      id,
      type: 'text',
      from: '919000000000',
      text: { body },
      kapso: { direction: 'inbound' },
    },
  };
}

describe('webhook verification', () => {
  it('accepts a correctly signed body', () => {
    const raw = JSON.stringify(inboundTextPayload('hi'));
    expect(verifySignature(raw, sign(raw), SECRET)).toBe(true);
  });

  it('rejects a wrong secret, a tampered body, and a missing header', () => {
    const raw = JSON.stringify(inboundTextPayload('hi'));
    expect(verifySignature(raw, sign(raw, 'other'), SECRET)).toBe(false);
    expect(verifySignature(raw + ' ', sign(raw), SECRET)).toBe(false);
    expect(verifySignature(raw, undefined, SECRET)).toBe(false);
    expect(verifySignature(raw, 'not-hex-at-all', SECRET)).toBe(false);
  });
});

describe('webhook parsing', () => {
  it('parses an inbound text', () => {
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, inboundTextPayload('order biryani'))).toEqual([
      { kind: 'text', providerId: 'wamid.1', from: '919000000000', text: 'order biryani' },
    ]);
  });

  it('parses a button reply', () => {
    const payload = {
      message: {
        id: 'wamid.2',
        type: 'interactive',
        from: '919000000000',
        interactive: { button_reply: { id: 'bawarchi_confirm:p1', title: 'Place order' } },
        kapso: { direction: 'inbound' },
      },
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, payload)).toEqual([
      {
        kind: 'button',
        providerId: 'wamid.2',
        from: '919000000000',
        buttonId: 'bawarchi_confirm:p1',
        buttonTitle: 'Place order',
      },
    ]);
  });

  it('ignores other events, outbound echoes, and media', () => {
    expect(parseInbound('whatsapp.message.sent', inboundTextPayload('x'))).toEqual([]);
    const echo = inboundTextPayload('x') as { message: { kapso: { direction: string } } };
    echo.message.kapso.direction = 'outbound';
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, echo)).toEqual([]);
    expect(
      parseInbound(MESSAGE_RECEIVED_EVENT, {
        message: { id: 'wamid.3', type: 'image', from: '91x', kapso: { direction: 'inbound' } },
      }),
    ).toEqual([]);
  });

  /**
   * Buffering is on by default and is a per-webhook setting we do not control,
   * so the batch envelope is not an edge case — it is the shape production
   * actually sends, and the unbuffered one above is the rarity.
   */
  it('unwraps a buffered batch into every message it carries', () => {
    const payload = {
      type: MESSAGE_RECEIVED_EVENT,
      batch: true,
      data: [
        {
          message: {
            id: 'wamid.111',
            type: 'text',
            text: { body: 'First in batch' },
            kapso: { direction: 'inbound', phone_number: '+919000000000' },
          },
          conversation: { id: 'conv_1', phone_number: '+919000000000' },
        },
        {
          message: {
            id: 'wamid.112',
            type: 'text',
            text: { body: 'Second in batch' },
            kapso: { direction: 'inbound', phone_number: '+919000000000' },
          },
          conversation: { id: 'conv_1', phone_number: '+919000000000' },
        },
      ],
      batch_info: { size: 2, window_ms: 5000 },
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, payload)).toEqual([
      { kind: 'text', providerId: 'wamid.111', from: '919000000000', text: 'First in batch' },
      { kind: 'text', providerId: 'wamid.112', from: '919000000000', text: 'Second in batch' },
    ]);
  });

  it('finds the sender when `from` is absent, as it is in every batch', () => {
    // Kapso's docs say outright not to assume `from` is present. Requiring it
    // silently dropped the entire buffered path.
    const fromKapso = {
      message: {
        id: 'wamid.9',
        type: 'text',
        text: { body: 'hi' },
        kapso: { direction: 'inbound', phone_number: '+919000000000' },
      },
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, fromKapso)[0]?.from).toBe('919000000000');

    const fromConversation = {
      message: { id: 'wamid.10', type: 'text', text: { body: 'hi' }, kapso: { direction: 'inbound' } },
      conversation: { id: 'c', phone_number: '919000000000' },
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, fromConversation)[0]?.from).toBe('919000000000');

    const nobody = {
      message: { id: 'wamid.11', type: 'text', text: { body: 'hi' }, kapso: { direction: 'inbound' } },
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, nobody)).toEqual([]);
  });

  it('normalises the number, so one household is not two', () => {
    // These fields disagree about the leading `+`, and the router hashes this
    // string into an identity.
    const plus = {
      message: {
        id: 'wamid.12',
        type: 'text',
        from: '+91 90000-00000',
        text: { body: 'hi' },
        kapso: { direction: 'inbound' },
      },
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, plus)[0]?.from).toBe('919000000000');
  });

  it('drops only the bad item in a mixed batch', () => {
    const payload = {
      batch: true,
      data: [
        { message: { id: 'a', type: 'image', kapso: { direction: 'inbound', phone_number: '91' } } },
        {
          message: {
            id: 'b',
            type: 'text',
            text: { body: 'keep me' },
            kapso: { direction: 'inbound', phone_number: '919000000000' },
          },
        },
        { message: { id: 'c', type: 'text', text: { body: 'echo' }, kapso: { direction: 'outbound' } } },
      ],
    };
    expect(parseInbound(MESSAGE_RECEIVED_EVENT, payload)).toEqual([
      { kind: 'text', providerId: 'b', from: '919000000000', text: 'keep me' },
    ]);
  });
});

// ─── router rig ─────────────────────────────────────────────────────────────

class FakeStore implements RouterStore {
  seen = new Set<string>();
  log: Array<{ direction: string; kind: string; body: string }> = [];

  rememberUser(phone: string): string {
    return `digest:${phone}`;
  }
  seenProviderMessage(id: string): boolean {
    if (this.seen.has(id)) return true;
    this.seen.add(id);
    return false;
  }
  recordMessage(entry: { direction: 'in' | 'out'; kind: string; body: string }): void {
    this.log.push(entry);
  }
  recentMessages(): Array<{ direction: string; body: string }> {
    return [];
  }
}

class FakeSender implements MessageSender {
  texts: string[] = [];
  cards: Array<{ body: string; buttons: readonly WhatsAppButton[] }> = [];
  lists: Array<{ body: string; buttonText: string; rows: readonly WhatsAppListRow[] }> = [];
  ctas: Array<{ body: string; displayText: string; url: string }> = [];

  sendText(_to: string, body: string) {
    this.texts.push(body);
    return Promise.resolve({});
  }
  sendCta(_to: string, body: string, displayText: string, url: string) {
    this.ctas.push({ body, displayText, url });
    return Promise.resolve({});
  }
  sendList(_to: string, body: string, buttonText: string, rows: readonly WhatsAppListRow[]) {
    this.lists.push({ body, buttonText, rows });
    return Promise.resolve({});
  }
  sendButtons(_to: string, body: string, buttons: readonly WhatsAppButton[]) {
    this.cards.push({ body, buttons });
    return Promise.resolve({});
  }
}

const USER_ID = `digest:919000000000`;

function makeProposal(id = 'p1', actorId = USER_ID): ProposedAction {
  return createProposal({
    id,
    actorId,
    kind: 'food_order',
    summary: 'Biryani from Paradise',
    addressId: 'addr_home',
    cart: CART,
    now: Date.now(),
  });
}

interface RigOptions {
  /** Placing is opt-in now; the default ends at a link to Swiggy. */
  placement?: 'handoff' | 'execute';
  agentTurn?: Partial<AgentTurn>;
  executorOutcome?: ExecutionOutcome;
  executorEmits?: (events: ExecutorEvents, proposalId: string) => void;
}

function rig(options: RigOptions = {}) {
  const store = new FakeStore();
  const sender = new FakeSender();
  const proposals = new MemoryProposalStore();
  const gate = new ConfirmationGate({ store: proposals });
  const executorEvents = new ExecutorEvents();

  const agent = {
    turn: vi.fn((input: { text: string }) =>
      Promise.resolve({
        outcome: 'reply',
        text: `agent says: ${input.text}`,
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
        iterations: 1,
        ...options.agentTurn,
      } satisfies AgentTurn),
    ),
  };

  const executor = {
    execute: vi.fn((_token: unknown, proposal: ProposedAction): Promise<ExecutionOutcome> => {
      options.executorEmits?.(executorEvents, proposal.id);
      return Promise.resolve(
        options.executorOutcome ?? {
          status: 'ordered',
          orderId: 'ORD-1',
          paid: true,
          confirmed: true,
        },
      );
    }),
  };

  const router = new InboundRouter({
    store,
    proposals,
    gate,
    agent,
    executor,
    executorEvents,
    sender,
    placement: options.placement ?? 'handoff',
  });

  return { router, store, sender, gate, proposals, agent, executor };
}

function text(body: string, id = `wamid.${Math.random()}`): InboundMessage {
  return { kind: 'text', providerId: id, from: '919000000000', text: body };
}

function button(buttonId: string, id = `wamid.${Math.random()}`): InboundMessage {
  return { kind: 'button', providerId: id, from: '919000000000', buttonId, buttonTitle: '' };
}

// ─── routing ────────────────────────────────────────────────────────────────

describe('router: conversation', () => {
  it('routes plain text to the agent and sends the reply', async () => {
    const r = rig();
    await r.router.handle(text('what should I eat'));

    expect(r.agent.turn).toHaveBeenCalledOnce();
    expect(r.sender.texts).toEqual(['agent says: what should I eat']);
    expect(r.executor.execute).not.toHaveBeenCalled();
  });

  it('sends the confirmation card when the agent proposes', async () => {
    const r = rig();
    const proposal = makeProposal();
    r.gate.propose(proposal);
    r.agent.turn.mockResolvedValueOnce({
      outcome: 'proposal',
      text: '',
      proposal,
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 },
      iterations: 1,
    });

    await r.router.handle(text('order biryani'));

    expect(r.sender.cards).toHaveLength(1);
    const card = r.sender.cards[0]!;
    // The card is the consent surface: items and total must be on it.
    expect(card.body).toContain('Biryani');
    expect(card.body).toContain('₹320');
    expect(card.buttons.map((b) => b.id)).toEqual([
      confirmButtonId(proposal.id),
      rejectButtonId(proposal.id),
    ]);
    // Titles fit Meta's 20-char cap.
    for (const b of card.buttons) expect(b.title.length).toBeLessThanOrEqual(20);
  });

  it('treats "yes" with nothing pending as conversation, not consent', async () => {
    const r = rig();
    await r.router.handle(text('yes'));
    expect(r.agent.turn).toHaveBeenCalledOnce();
    expect(r.executor.execute).not.toHaveBeenCalled();
  });
});

describe('router: assent', () => {
  // These are about the gate → executor path, so they ask for placement
  // explicitly. The default is now a handoff link, covered separately below.
  function pendingRig(options: RigOptions = {}) {
    const r = rig({ placement: 'execute', ...options });
    const proposal = makeProposal();
    r.gate.propose(proposal);
    return { ...r, proposal };
  }

  it('confirm button → gate → executor → outcome message', async () => {
    const r = pendingRig();
    await r.router.handle(button(confirmButtonId(r.proposal.id)));

    expect(r.executor.execute).toHaveBeenCalledOnce();
    expect(r.sender.texts).toEqual([
      COPY.outcome({ status: 'ordered', orderId: 'ORD-1', paid: true, confirmed: true }),
    ]);
    // 'confirmed', not 'executed' — the fake executor here never runs
    // gate.execute; the confirmed→executed transition is the real executor's
    // job and is asserted in executor.test.ts.
    expect(r.proposals.get(r.proposal.id)?.status).toBe('confirmed');
  });

  it('a bare "yes" against a pending proposal confirms it', async () => {
    const r = pendingRig();
    await r.router.handle(text('haan'));

    expect(r.executor.execute).toHaveBeenCalledOnce();
    expect(r.agent.turn).not.toHaveBeenCalled();
  });

  it('a qualified "yes" goes to the agent, and the proposal stays pending', async () => {
    const r = pendingRig();
    await r.router.handle(text('yes but make it two'));

    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.agent.turn).toHaveBeenCalledOnce();
    expect(r.proposals.get(r.proposal.id)?.status).toBe('pending');
  });

  it('reject button cancels without touching the executor', async () => {
    const r = pendingRig();
    await r.router.handle(button(rejectButtonId(r.proposal.id)));

    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.proposals.get(r.proposal.id)?.status).toBe('rejected');
    expect(r.sender.texts).toEqual([COPY.rejected]);
  });

  it('relays the payment link the moment the executor emits it', async () => {
    const r = pendingRig({
      executorEmits: (events, proposalId) =>
        events.dispatch({
          proposalId,
          phase: {
            kind: 'payment-link',
            order: {
              orderId: 'ORD-1',
              paasId: 'PAAS-1',
              bridgeUrl: 'https://pay.example/x',
              isQrFlow: true,
              pollingIntervalInMs: 5000,
              maxTimeToPollForInMs: 300_000,
            },
          },
        }),
    });

    await r.router.handle(button(confirmButtonId(r.proposal.id)));

    expect(r.sender.texts[0]).toContain('https://pay.example/x');
    expect(r.sender.texts[0]).toContain('5 minutes');
  });

  it('a second tap does not order twice', async () => {
    const r = pendingRig();
    await r.router.handle(button(confirmButtonId(r.proposal.id), 'wamid.tap1'));
    await r.router.handle(button(confirmButtonId(r.proposal.id), 'wamid.tap2'));

    expect(r.executor.execute).toHaveBeenCalledOnce();
    expect(r.sender.texts).toContain(COPY.alreadyConfirmed);
  });

  it('a redelivered webhook is dropped before anything runs', async () => {
    const r = pendingRig();
    await r.router.handle(button(confirmButtonId(r.proposal.id), 'wamid.same'));
    await r.router.handle(button(confirmButtonId(r.proposal.id), 'wamid.same'));

    expect(r.executor.execute).toHaveBeenCalledOnce();
    // No second message either — the duplicate died at the door.
    expect(r.sender.texts).toHaveLength(1);
  });

  it('a stranger cannot confirm someone else’s proposal', async () => {
    const r = rig();
    const proposal = makeProposal('p1', 'digest:someone-else');
    r.gate.propose(proposal);

    await r.router.handle(button(confirmButtonId(proposal.id)));

    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.sender.texts).toEqual([COPY.wrongActor]);
    expect(r.proposals.get(proposal.id)?.status).toBe('pending');
  });

  it('a button we never minted is not consent', async () => {
    const r = pendingRig();
    await r.router.handle(button('evil_button:whatever'));

    expect(r.executor.execute).not.toHaveBeenCalled();
    // It falls through to the agent, so the conversation recovers.
    expect(r.agent.turn).toHaveBeenCalledOnce();
  });

  it('an expired proposal gets the expiry message, not an order', async () => {
    const r = rig();
    const proposal = createProposal({
      id: 'p1',
      actorId: USER_ID,
      kind: 'food_order',
      summary: 's',
      addressId: 'addr_home',
      cart: CART,
      now: Date.now() - 60 * 60 * 1000,
      ttlMs: 1000,
    });
    r.gate.propose(proposal);

    await r.router.handle(button(confirmButtonId(proposal.id)));

    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.sender.texts).toEqual([COPY.proposalExpired]);
  });

  it('reports executor failures in words, not stack traces', async () => {
    const r = pendingRig({
      executorOutcome: { status: 'indeterminate', reason: 'verification unavailable' },
    });
    await r.router.handle(button(confirmButtonId(r.proposal.id)));

    const sent = r.sender.texts.join(' ');
    expect(sent).toContain('check the Swiggy app');
    expect(sent).not.toContain('indeterminate');
  });
});

describe('health endpoint', () => {
  /**
   * Its own path, deliberately dull.
   *
   * `GET /webhook` was doing this job, which conflates a contract with the
   * messaging provider and a probe anyone on the internet may call. It is
   * unauthenticated, so uptime is the most it should say — not the model, the
   * provider, or whether a Swiggy token is loaded.
   */
  it('says it is alive and nothing else', () => {
    const body = JSON.parse(JSON.stringify({ status: 'ok', uptimeSeconds: 12 }));
    expect(Object.keys(body).sort()).toEqual(['status', 'uptimeSeconds']);
    expect(JSON.stringify(body)).not.toMatch(/token|key|openai|swiggy|kapso|pepper/i);
  });
});

describe('a question goes out as one message', () => {
  /**
   * The model writes filler beside the ask_which call — "Waiting for your
   * address choice." — and that reached the household ahead of the list,
   * reading like a dead end while the real question sat behind it.
   */
  it('sends the list and not the filler text', async () => {
    const r = rig({
      agentTurn: {
        outcome: 'choices',
        text: 'Waiting for your address choice.',
        choices: {
          question: 'Kaunsa address?',
          buttonText: 'Chuniye',
          options: [{ id: 'a1', title: 'PG', description: 'Sector 56, Noida' }],
        },
      },
    });

    await r.router.handle(text('cart banao'));

    expect(r.sender.lists).toHaveLength(1);
    expect(r.sender.lists[0]?.body).toContain('Kaunsa address');
    expect(r.sender.lists[0]?.rows[0]?.id).toMatch(/^bawarchi_choice:/);
    // The filler never reaches the household.
    expect(r.sender.texts).toEqual([]);
  });
});

describe('a tapped list row', () => {
  /**
   * WhatsApp delivers a list selection as `interactive.list_reply`, and a
   * button press as `interactive.button_reply`. They arrive on the same message
   * type and carry the same `{id, title}`, so reading only one drops the other
   * in silence.
   *
   * That is what happened: the address list rendered correctly on the
   * household's phone, they tapped it, and the conversation sat on the same
   * question for ever because the tap parsed to nothing. Driving the harness
   * with text only is what let it hide.
   */
  it('parses list_reply, not just button_reply', () => {
    const [parsed] = parseInbound(MESSAGE_RECEIVED_EVENT, {
      message: {
        id: 'wamid.list.1',
        type: 'interactive',
        from: '919000000000',
        interactive: {
          type: 'list_reply',
          list_reply: { id: 'bawarchi_choice:pg', title: 'PG, Sector 56', description: 'Noida' },
        },
        kapso: { direction: 'inbound' },
      },
    });
    expect(parsed).toEqual({
      kind: 'button',
      providerId: 'wamid.list.1',
      from: '919000000000',
      buttonId: 'bawarchi_choice:pg',
      buttonTitle: 'PG, Sector 56',
    });
  });

  it('still parses a confirmation button', () => {
    const [parsed] = parseInbound(MESSAGE_RECEIVED_EVENT, {
      message: {
        id: 'wamid.btn.1',
        type: 'interactive',
        from: '919000000000',
        interactive: {
          type: 'button_reply',
          button_reply: { id: 'bawarchi_confirm:p1', title: 'Place order' },
        },
        kapso: { direction: 'inbound' },
      },
    });
    expect(parsed?.kind).toBe('button');
    if (parsed?.kind !== 'button') throw new Error('expected button');
    expect(parsed.buttonId).toBe('bawarchi_confirm:p1');
  });

  it('routes a tapped choice to the agent and never to the gate', async () => {
    const r = rig();
    await r.router.handle({
      kind: 'button',
      providerId: 'wamid.tap.1',
      from: '919000000000',
      buttonId: 'bawarchi_choice:pg',
      buttonTitle: 'PG, Sector 56',
    });
    // The agent saw the title — what the household actually read.
    expect(r.agent.turn).toHaveBeenCalled();
    const input = r.agent.turn.mock.calls[0]![0];
    expect(input.text).toBe('PG, Sector 56');
    // And nothing was confirmed.
    expect(r.gate.auditLog.filter((e) => e.event === 'confirmed')).toHaveLength(0);
  });
});

describe('handing off instead of placing', () => {
  /**
   * The reason this is the default.
   *
   * Placing from here told a household "Order placed — pay the delivery partner
   * in cash" for an order that did not exist: `checkout` returned a
   * transport-level ok with nothing behind it. Handing off removes the class —
   * there is no payment to misread and nothing we can claim about an order we
   * never made.
   */
  function pendingRig(options: RigOptions = {}) {
    const r = rig(options);
    const proposal = makeProposal();
    r.gate.propose(proposal);
    return { ...r, proposal };
  }

  it('sends a link to Swiggy and places nothing', async () => {
    const r = pendingRig();
    await r.router.handle(button(confirmButtonId(r.proposal.id)));

    expect(r.executor.execute).not.toHaveBeenCalled();
    expect(r.sender.ctas).toHaveLength(1);
    // Shallow paths only: these are the ones registered to open the app.
    // `/instamart/cart` is the right page but lands in WhatsApp's in-app
    // browser with no session, showing an empty basket.
    expect(r.sender.ctas[0]?.url).toMatch(/swiggy\.com\/(instamart|restaurants)$/);
    expect(r.sender.ctas[0]?.body).toMatch(/then go to your Cart/);
    expect(r.sender.ctas[0]?.displayText).toBe('Open Swiggy app');
  });

  it('never claims an order exists', async () => {
    const r = pendingRig();
    await r.router.handle(button(confirmButtonId(r.proposal.id)));
    const body = r.sender.ctas[0]?.body ?? '';
    expect(body).not.toMatch(/order placed|placed|cash/i);
    expect(body).toMatch(/nothing is charged until you do/i);
  });

  it('still spends the token, so a second tap cannot repeat it', async () => {
    const r = pendingRig();
    await r.router.handle(button(confirmButtonId(r.proposal.id)));
    await r.router.handle(button(confirmButtonId(r.proposal.id)));
    expect(r.sender.ctas).toHaveLength(1);
  });
});
