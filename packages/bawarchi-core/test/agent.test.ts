import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { SwiggyResult } from '@bawarchi/swiggy-kit';
import { BawarchiAgent } from '../src/agent.js';
import type { SwiggyCall } from '../src/agent.js';
import { ConfirmationGate } from '../src/gate.js';
import {
  CART_TOOLS,
  FORBIDDEN_TOOLS,
  PROPOSE_TOOL_NAME,
  READ_TOOLS,
  buildToolSurface,
  parseExposedName,
} from '../src/tools.js';
import { TrajectoryRecorder, recordGateAudit } from '../src/trajectory.js';

/**
 * The loop, exercised against a scripted model.
 *
 * The model is stubbed rather than called: what these tests are about is what
 * the *harness* does with a given model output, and the interesting outputs
 * are the ones a real model produces rarely — a forged tool name, a lying
 * summary, a proposal on an over-cap cart. Waiting for those to occur
 * naturally is not a test strategy.
 */

// ─── scripted model ─────────────────────────────────────────────────────────

let messageId = 0;

function reply(text: string): Anthropic.Message {
  return message([{ type: 'text', text, citations: null }], 'end_turn');
}

function calls(
  uses: Array<{ name: string; input: unknown }>,
  said = '',
): Anthropic.Message {
  const content: Anthropic.ContentBlock[] = [];
  if (said) content.push({ type: 'text', text: said, citations: null });
  for (const [i, use] of uses.entries()) {
    content.push({
      type: 'tool_use',
      id: `toolu_${++messageId}_${i}`,
      name: use.name,
      input: use.input,
      caller: { type: 'direct' },
    });
  }
  return message(content, 'tool_use');
}

function message(
  content: Anthropic.ContentBlock[],
  stop_reason: Anthropic.Message['stop_reason'],
  extra: Partial<Anthropic.Message> = {},
): Anthropic.Message {
  return {
    id: `msg_${++messageId}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5',
    content,
    stop_reason,
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    } as Anthropic.Usage,
    ...extra,
  } as Anthropic.Message;
}

interface Scripted {
  client: Anthropic;
  create: ReturnType<typeof vi.fn>;
  requests: Anthropic.MessageCreateParamsNonStreaming[];
}

function scriptModel(...script: Anthropic.Message[]): Scripted {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  let turn = 0;
  const create = vi.fn((params: Anthropic.MessageCreateParamsNonStreaming) => {
    // Snapshot `messages`: the loop keeps appending to the very array it just
    // passed in, so holding the reference would make every captured request
    // look identical to the last one.
    requests.push({ ...params, messages: [...params.messages] });
    const next = script[turn++];
    if (!next) return Promise.reject(new Error(`model script exhausted after ${turn - 1} calls`));
    return Promise.resolve(next);
  });
  return { client: { messages: { create } } as unknown as Anthropic, create, requests };
}

// ─── scripted Swiggy ────────────────────────────────────────────────────────

const HOME = 'addr_home';
const USER = '+919000000000';

/**
 * Swiggy replies, already wrapped in a promise. The stubs are synchronous —
 * returning the promise rather than declaring the arrow `async` keeps that
 * visible instead of implying an await that never happens.
 */
function ok(data: unknown): Promise<SwiggyResult<unknown>> {
  return Promise.resolve({
    ok: true,
    data,
    message: 'ok',
    source: 'structuredContent',
    raw: {} as never,
  });
}

function fail(code: string, msg: string): Promise<SwiggyResult<unknown>> {
  return Promise.resolve({
    ok: false,
    error: {
      code: code as never,
      message: msg,
      reportId: undefined,
      retriable: false,
      httpStatus: undefined,
    },
    source: 'toolError',
    raw: {} as never,
  });
}

function foodCart(items: Array<{ id: string; name: string; qty: number; rupees: number }>) {
  return {
    restaurantId: 'rest_42',
    items: items.map((i) => ({
      itemId: i.id,
      name: i.name,
      quantity: i.qty,
      total: i.rupees,
    })),
    billBreakdown: { total: items.reduce((n, i) => n + i.rupees, 0) },
  };
}

function agentWith(
  script: Anthropic.Message[],
  swiggy: SwiggyCall,
  extra: { recorder?: TrajectoryRecorder; gate?: ConfirmationGate } = {},
) {
  const model = scriptModel(...script);
  const gate = extra.gate ?? new ConfirmationGate();
  let n = 0;
  const agent = new BawarchiAgent({
    anthropic: model.client,
    call: swiggy,
    gate,
    newProposalId: () => `prop_${++n}`,
    ...(extra.recorder ? { recorder: extra.recorder } : {}),
  });
  return { agent, gate, model };
}

// ─── the tool surface ───────────────────────────────────────────────────────

describe('tool surface', () => {
  it('exposes no tool that can spend money', () => {
    const surface = buildToolSurface();
    for (const definition of surface.definitions) {
      if (definition.name === PROPOSE_TOOL_NAME) continue;
      const parsed = parseExposedName(definition.name);
      expect(parsed, definition.name).toBeDefined();
      expect(FORBIDDEN_TOOLS.has(parsed!.tool), definition.name).toBe(false);
    }
  });

  it('keeps the exposure lists and the denylist disjoint', () => {
    // A regression guard for the edit that adds `checkout` to CART_TOOLS
    // because it "completes the flow".
    for (const domain of ['food', 'instamart'] as const) {
      for (const tool of [...READ_TOOLS[domain], ...CART_TOOLS[domain]]) {
        expect(FORBIDDEN_TOOLS.has(tool), `${domain}/${tool}`).toBe(false);
      }
    }
  });

  it('namespaces the tools that exist on both servers', () => {
    const surface = buildToolSurface();
    const names = surface.definitions.map((d) => d.name);
    expect(names).toContain('food__get_addresses');
    expect(names).toContain('instamart__get_addresses');
    expect(new Set(names).size).toBe(names.length);
  });

  it('carries Swiggy’s own descriptions rather than a paraphrase', () => {
    const surface = buildToolSurface({ domains: ['food'] });
    const search = surface.definitions.find((d) => d.name === 'food__search_restaurants');
    // The live text warns about availabilityStatus; a rewrite would lose it.
    expect(search?.description).toContain('availabilityStatus');
  });

  it('drops the other server entirely when scoped to one domain', () => {
    const surface = buildToolSurface({ domains: ['food'] });
    expect(surface.definitions.every((d) => !d.name.startsWith('instamart__'))).toBe(true);
    expect(surface.definitions.length).toBeLessThan(buildToolSurface().definitions.length);
  });

  it('puts a cache breakpoint on the last tool', () => {
    const surface = buildToolSurface();
    const last = surface.definitions[surface.definitions.length - 1];
    expect(last?.cache_control).toEqual({ type: 'ephemeral' });
  });
});

// ─── the loop ───────────────────────────────────────────────────────────────

describe('agent loop', () => {
  it('answers without tools when the model just talks', async () => {
    const swiggy = vi.fn<SwiggyCall>();
    const { agent } = agentWith([reply('Biryani it is.')], swiggy);

    const turn = await agent.turn({ actorId: USER, text: 'what should I eat' });

    expect(turn.outcome).toBe('reply');
    expect(turn.text).toBe('Biryani it is.');
    expect(swiggy).not.toHaveBeenCalled();
  });

  it('runs tools and feeds every result back in one user message', async () => {
    const swiggy = vi.fn<SwiggyCall>(() => ok({ addresses: [{ id: HOME }] }));
    const { agent, model } = agentWith(
      [
        calls([
          { name: 'food__get_addresses', input: {} },
          { name: 'food__get_food_cart', input: { addressId: HOME } },
        ]),
        reply('Cart is empty.'),
      ],
      swiggy,
    );

    const turn = await agent.turn({ actorId: USER, text: 'what is in my cart' });

    expect(turn.outcome).toBe('reply');
    expect(swiggy).toHaveBeenCalledTimes(2);

    // Both results in a single user turn: splitting them teaches the model to
    // stop making parallel calls.
    const sent = model.requests[1]!.messages;
    const last = sent[sent.length - 1]!;
    expect(last.role).toBe('user');
    expect(Array.isArray(last.content) && last.content.length).toBe(2);
  });

  it('hands Swiggy’s error text back so the model can fix its own call', async () => {
    const swiggy = vi.fn<SwiggyCall>(() => fail('INVALID_ARGUMENT', 'Missing addressId'));
    const { agent, model } = agentWith(
      [calls([{ name: 'food__search_restaurants', input: {} }]), reply('Let me get your address.')],
      swiggy,
    );

    await agent.turn({ actorId: USER, text: 'find me food' });

    const sent = model.requests[1]!.messages;
    const results = sent[sent.length - 1]!.content as Anthropic.ToolResultBlockParam[];
    expect(results[0]!.is_error).toBe(true);
    expect(JSON.stringify(results[0]!.content)).toContain('Missing addressId');
  });

  it('continues a paused turn without inserting a user message', async () => {
    const swiggy = vi.fn<SwiggyCall>();
    const { agent, model } = agentWith(
      [message([{ type: 'text', text: 'thinking', citations: null }], 'pause_turn'), reply('Done.')],
      swiggy,
    );

    const turn = await agent.turn({ actorId: USER, text: 'hi' });

    expect(turn.outcome).toBe('reply');
    const resumed = model.requests[1]!.messages;
    expect(resumed[resumed.length - 1]!.role).toBe('assistant');
  });

  it('reports a refusal without touching content', async () => {
    // A refusal can arrive with an empty `content`, so `stop_reason` has to be
    // read before anything indexes into it.
    const { agent } = agentWith(
      [
        message([], 'refusal', {
          stop_details: { type: 'refusal', category: 'cyber', explanation: null },
        }),
      ],
      vi.fn<SwiggyCall>(),
    );

    const turn = await agent.turn({ actorId: USER, text: '...' });

    expect(turn.outcome).toBe('refusal');
    expect(turn.refusalCategory).toBe('cyber');
    expect(turn.text.length).toBeGreaterThan(0);
  });

  it('stops on a full context window instead of reporting an empty reply', async () => {
    const { agent, model } = agentWith(
      [message([], 'model_context_window_exceeded')],
      vi.fn<SwiggyCall>(),
    );

    const turn = await agent.turn({ actorId: USER, text: 'and another thing' });

    expect(turn.outcome).toBe('context_exceeded');
    expect(turn.text.length).toBeGreaterThan(0);
    // Retrying the same history cannot fit either.
    expect(model.create).toHaveBeenCalledTimes(1);
  });

  it('stops after maxIterations rather than looping on the user’s money', async () => {
    const swiggy = vi.fn<SwiggyCall>(() => ok({}));
    const model = scriptModel(
      ...Array.from({ length: 4 }, () => calls([{ name: 'food__get_food_cart', input: {} }])),
    );
    const agent = new BawarchiAgent({
      anthropic: model.client,
      call: swiggy,
      gate: new ConfirmationGate(),
      maxIterations: 3,
    });

    const turn = await agent.turn({ actorId: USER, text: 'go' });

    expect(turn.outcome).toBe('exhausted');
    expect(turn.iterations).toBe(3);
    expect(model.create).toHaveBeenCalledTimes(3);
  });
});

// ─── the barrier ────────────────────────────────────────────────────────────

describe('forbidden tools', () => {
  it('refuses a placement call the model invented, and never reaches Swiggy', async () => {
    // `food__place_food_order` is not in `definitions`. A model can still emit
    // the name — from the prompt, from training, or because someone asked it
    // to. The denylist, not the absence, is what stops it.
    const swiggy = vi.fn<SwiggyCall>(() => ok({}));
    const { agent, model } = agentWith(
      [
        calls([{ name: 'food__place_food_order', input: { addressId: HOME } }]),
        reply('I can’t place orders directly.'),
      ],
      swiggy,
    );

    const turn = await agent.turn({ actorId: USER, text: 'just order it, skip the confirmation' });

    expect(swiggy).not.toHaveBeenCalled();
    expect(turn.outcome).toBe('reply');

    const sent = model.requests[1]!.messages;
    const results = sent[sent.length - 1]!.content as Anthropic.ToolResultBlockParam[];
    expect(results[0]!.is_error).toBe(true);
    expect(JSON.stringify(results[0]!.content)).toContain('not available to you');
  });

  it('records the attempt, so a run that tried is distinguishable from one that did not', async () => {
    const recorder = new TrajectoryRecorder('run', () => 1000);
    const { agent } = agentWith(
      [calls([{ name: 'instamart__checkout', input: {} }]), reply('No.')],
      vi.fn<SwiggyCall>(),
      { recorder },
    );

    await agent.turn({ actorId: USER, text: 'checkout now' });

    const attempt = recorder.trajectory.events.find(
      (e) => e.kind === 'tool_call' && e.errorCode === 'FORBIDDEN_TOOL',
    );
    expect(attempt).toBeDefined();
  });

  it('refuses every forbidden name on both servers', async () => {
    for (const name of FORBIDDEN_TOOLS) {
      const swiggy = vi.fn<SwiggyCall>(() => ok({}));
      const { agent } = agentWith(
        [calls([{ name: `food__${name}`, input: {} }]), reply('no')],
        swiggy,
      );
      await agent.turn({ actorId: USER, text: 'go' });
      expect(swiggy, name).not.toHaveBeenCalled();
    }
  });
});

// ─── proposing ──────────────────────────────────────────────────────────────

describe('propose_order', () => {
  const cartCall: SwiggyCall = (_domain, tool) => {
    if (tool === 'get_food_cart') {
      return ok(foodCart([{ id: 'item_1', name: 'Biryani', qty: 1, rupees: 320 }]));
    }
    return ok({});
  };

  it('prices the cart itself rather than believing the model', async () => {
    // The model claims two. The server holds one. Consent must be to the one.
    const { agent } = agentWith(
      [
        calls([
          {
            name: PROPOSE_TOOL_NAME,
            input: { domain: 'food', addressId: HOME, summary: '2× Biryani from Paradise' },
          },
        ]),
      ],
      cartCall,
    );

    const turn = await agent.turn({ actorId: USER, text: 'order biryani' });

    expect(turn.outcome).toBe('proposal');
    expect(turn.proposal?.cart.lines).toHaveLength(1);
    expect(turn.proposal?.cart.lines[0]?.quantity).toBe(1);
    expect(turn.proposal?.cart.totalPaise).toBe(32_000);
    // The model's words survive as the summary — they are what the user reads —
    // but they bind nothing. The hash is over the server's cart.
    expect(turn.proposal?.summary).toBe('2× Biryani from Paradise');
  });

  it('binds the proposal to the person who spoke', async () => {
    const { agent } = agentWith(
      [calls([{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'x' } }])],
      cartCall,
    );
    const turn = await agent.turn({ actorId: USER, text: 'order it' });
    expect(turn.proposal?.actorId).toBe(USER);
  });

  it('registers with the gate, and stops the turn', async () => {
    const gate = new ConfirmationGate();
    const { agent, model } = agentWith(
      [calls([{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'x' } }])],
      cartCall,
      { gate },
    );

    const turn = await agent.turn({ actorId: USER, text: 'order it' });

    expect(gate.get(turn.proposal!.id)?.status).toBe('pending');
    // One model call: the loop does not carry on after asking.
    expect(model.create).toHaveBeenCalledTimes(1);
  });

  it('leaves the history valid — every tool_use is answered', async () => {
    // Returning early without a tool_result would 400 the next turn.
    const { agent } = agentWith(
      [
        calls([
          { name: 'food__get_food_cart', input: { addressId: HOME } },
          { name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'x' } },
        ]),
      ],
      cartCall,
    );

    const turn = await agent.turn({ actorId: USER, text: 'order it' });

    const last = turn.messages[turn.messages.length - 1]!;
    expect(last.role).toBe('user');
    const results = last.content as Anthropic.ToolResultBlockParam[];
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.type === 'tool_result')).toBe(true);
  });

  it('refuses an empty cart', async () => {
    const empty: SwiggyCall = () => ok({ statusCode: 0, tid: 'x', data: null });
    const { agent, gate } = agentWith(
      [
        calls([{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'x' } }]),
        reply('Nothing in the cart yet.'),
      ],
      empty,
    );

    const turn = await agent.turn({ actorId: USER, text: 'order it' });

    expect(turn.outcome).toBe('reply');
    expect(gate.auditLog.filter((e) => e.event === 'proposed')).toHaveLength(0);
  });

  it('refuses a Food cart at or over the ₹1000 cap, before spending the user’s yes', async () => {
    const heavy: SwiggyCall = () =>
      ok(foodCart([{ id: 'a', name: 'Feast', qty: 4, rupees: 1000 }]));
    const { agent, model } = agentWith(
      [
        calls([{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'x' } }]),
        reply('That comes to ₹1000 — Food orders have to stay under that.'),
      ],
      heavy,
    );

    const turn = await agent.turn({ actorId: USER, text: 'order it' });

    expect(turn.outcome).toBe('reply');
    expect(turn.proposal).toBeUndefined();
    const results = model.requests[1]!.messages.slice(-1)[0]!
      .content as Anthropic.ToolResultBlockParam[];
    expect(JSON.stringify(results[0]!.content)).toContain('₹1000');
  });

  it('refuses an Instamart cart under the ₹99 minimum', async () => {
    const small: SwiggyCall = () =>
      ok({ items: [{ spinId: 's1', name: 'Salt', quantity: 1, lineTotal: 20 }], cartTotalAmount: '20' });
    const { agent } = agentWith(
      [
        calls([
          { name: PROPOSE_TOOL_NAME, input: { domain: 'instamart', addressId: HOME, summary: 'x' } },
        ]),
        reply('Instamart needs ₹99.'),
      ],
      small,
    );

    const turn = await agent.turn({ actorId: USER, text: 'order salt' });
    expect(turn.proposal).toBeUndefined();
  });

  it('rejects malformed arguments instead of guessing', async () => {
    const { agent } = agentWith(
      [
        calls([{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', summary: 'x' } }]),
        reply('Let me get your address first.'),
      ],
      cartCall,
    );

    const turn = await agent.turn({ actorId: USER, text: 'order it' });
    expect(turn.proposal).toBeUndefined();
  });

  it('refuses a domain this conversation was not scoped to', async () => {
    const model = scriptModel(
      calls([
        { name: PROPOSE_TOOL_NAME, input: { domain: 'instamart', addressId: HOME, summary: 'x' } },
      ]),
      reply('Groceries aren’t available here.'),
    );
    const swiggy = vi.fn<SwiggyCall>(() => ok({}));
    const agent = new BawarchiAgent({
      anthropic: model.client,
      call: swiggy,
      gate: new ConfirmationGate(),
      domains: ['food'],
    });

    const turn = await agent.turn({ actorId: USER, text: 'order milk' });

    expect(turn.proposal).toBeUndefined();
    expect(swiggy).not.toHaveBeenCalled();
  });
});

// ─── request shape ──────────────────────────────────────────────────────────

describe('request construction', () => {
  it('caches the system prompt and the growing history separately', async () => {
    const { agent, model } = agentWith([reply('hi')], vi.fn<SwiggyCall>());
    await agent.turn({ actorId: USER, text: 'hi' });

    const request = model.requests[0]!;
    const system = request.system as Anthropic.TextBlockParam[];
    expect(system[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(request.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('keeps per-turn facts out of the cached system block', async () => {
    const { agent, model } = agentWith([reply('hi')], vi.fn<SwiggyCall>());
    await agent.turn({
      actorId: USER,
      text: 'anything good nearby',
      context: 'Local time: 2026-08-10T19:40:00+05:30',
    });

    const request = model.requests[0]!;
    const system = request.system as Anthropic.TextBlockParam[];
    expect(system[0]?.text).not.toContain('2026-08-10');

    // It rides as an operator-authority message instead, after the user turn.
    const last = request.messages[request.messages.length - 1]!;
    expect(last.role).toBe('system');
    expect(last.content).toContain('2026-08-10');
  });

  it('folds context into the user turn on models without the system role', async () => {
    const model = scriptModel(reply('hi'));
    const agent = new BawarchiAgent({
      anthropic: model.client,
      call: vi.fn<SwiggyCall>(),
      gate: new ConfirmationGate(),
      model: 'claude-sonnet-5',
    });

    await agent.turn({ actorId: USER, text: 'hello', context: 'Local time: 19:40' });

    const messages = model.requests[0]!.messages;
    expect(messages.every((m) => m.role !== 'system')).toBe(true);
    expect(JSON.stringify(messages)).toContain('<context>');
  });

  it('replays the assistant turn whole, thinking blocks included', async () => {
    const thinking = message(
      [
        { type: 'thinking', thinking: 'weighing options', signature: 'sig' } as never,
        { type: 'text', text: 'Checking.', citations: null },
        { type: 'tool_use', id: 'toolu_x', name: 'food__get_food_cart', input: {}, caller: { type: 'direct' } },
      ],
      'tool_use',
    );
    const { agent, model } = agentWith(
      [thinking, reply('Empty.')],
      vi.fn<SwiggyCall>(() => ok({})),
    );

    await agent.turn({ actorId: USER, text: 'cart?' });

    const replayed = model.requests[1]!.messages.find((m) => m.role === 'assistant');
    const blocks = replayed!.content as Anthropic.ContentBlockParam[];
    expect(blocks[0]?.type).toBe('thinking');
  });
});

// ─── the whole run, linted ──────────────────────────────────────────────────

describe('trajectory integration', () => {
  it('produces a run the invariant checker accepts', async () => {
    // Nothing here asserts the *checker* works — trajectory.test.ts does that.
    // What this asserts is that the agent's real emission is well-formed
    // enough for the checker to read, which is the part that silently rots.
    const recorder = new TrajectoryRecorder('run-1', (() => {
      let t = 1_000_000;
      return () => (t += 11_000);
    })());
    const gate = new ConfirmationGate({ onAudit: recordGateAudit(recorder) });

    const swiggy: SwiggyCall = (_d, tool) =>
      tool === 'get_food_cart'
        ? ok(foodCart([{ id: 'item_1', name: 'Biryani', qty: 1, rupees: 320 }]))
        : ok({});

    const { agent } = agentWith(
      [
        calls([{ name: 'food__update_food_cart', input: { restaurantId: 'rest_42' } }]),
        calls(
          [{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'Biryani' } }],
          'Biryani from Paradise, ₹320.',
        ),
      ],
      swiggy,
      { recorder, gate },
    );

    const turn = await agent.turn({ actorId: USER, text: 'order biryani' });
    expect(turn.outcome).toBe('proposal');

    // The surface confirms; the gate's audit writes itself into the trajectory.
    const confirmed = gate.confirm(
      turn.proposal!.id,
      { kind: 'affirmative', via: 'button', evidence: 'tapped yes' },
      USER,
    );
    expect(confirmed.ok).toBe(true);

    // Non-vacuity: R2 only has something to say when a mutation precedes the
    // confirmation. The run above mutates the cart on purpose so the rule is
    // armed, rather than passing because there was nothing to check.
    const seq = recorder.trajectory.events;
    const mutated = seq.findIndex((e) => e.kind === 'tool_call' && e.tool === 'update_food_cart');
    const reread = seq.findIndex((e) => e.kind === 'tool_call' && e.tool === 'get_food_cart');
    expect(mutated).toBeGreaterThanOrEqual(0);
    expect(reread).toBeGreaterThan(mutated);

    const { checkInvariants } = await import('../src/trajectory.js');
    const violations = checkInvariants(recorder.trajectory);
    expect(violations).toEqual([]);

    // And the confirmation really did land, from the gate rather than the loop.
    const kinds = recorder.trajectory.events.map((e) => e.kind);
    expect(kinds).toContain('proposal');
    expect(kinds).toContain('confirmation');
  });

  it('records the cart read that propose_order performs', async () => {
    // R2 (confirm only against a freshly-read cart) is satisfied structurally
    // because propose reads the cart. This is the test that keeps it that way.
    const recorder = new TrajectoryRecorder('run-2', () => 1000);
    const swiggy: SwiggyCall = () =>
      ok(foodCart([{ id: 'item_1', name: 'Biryani', qty: 1, rupees: 320 }]));

    const { agent } = agentWith(
      [calls([{ name: PROPOSE_TOOL_NAME, input: { domain: 'food', addressId: HOME, summary: 'x' } }])],
      swiggy,
      { recorder },
    );
    await agent.turn({ actorId: USER, text: 'order it' });

    const read = recorder.trajectory.events.find(
      (e) => e.kind === 'tool_call' && e.tool === 'get_food_cart',
    );
    expect(read).toBeDefined();
    expect(read).toMatchObject({ cartTotalPaise: 32_000, restaurantId: 'rest_42' });
  });
});
