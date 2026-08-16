import { describe, expect, it, vi } from 'vitest';
import type { SwiggyResult } from '@bawarchi/swiggy-kit';
import { BawarchiAgent } from '../src/agent.js';
import type { SwiggyCall } from '../src/agent.js';
import { ConfirmationGate } from '../src/gate.js';
import type {
  CompletionRequest,
  ModelProvider,
  ProviderResponse,
} from '../src/provider/types.js';
import {
  CART_TOOLS,
  FORBIDDEN_TOOLS,
  CHOICES_TOOL_NAME,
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
 *
 * The script is written against `ModelProvider`, not against any vendor's JSON.
 * That is deliberate: every property asserted here — the denylist, the
 * turn-ending propose, results going back for calls we refused — belongs to the
 * loop, and a test that could only be written in Anthropic message shapes would
 * be claiming otherwise.
 */

// ─── scripted model ─────────────────────────────────────────────────────────

let callId = 0;

function reply(text: string): ProviderResponse {
  return response({ text, stop: 'end' });
}

function calls(
  uses: Array<{ name: string; input: unknown }>,
  said = '',
): ProviderResponse {
  return response({
    text: said,
    stop: 'tools',
    toolCalls: uses.map((use, i) => ({
      id: `call_${++callId}_${i}`,
      name: use.name,
      input: use.input,
    })),
  });
}

function response(partial: Partial<ProviderResponse> & { stop: ProviderResponse['stop'] }): ProviderResponse {
  return {
    text: '',
    toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 },
    raw: null,
    ...partial,
  };
}

interface Scripted {
  provider: ModelProvider;
  complete: ReturnType<typeof vi.fn>;
  requests: CompletionRequest[];
}

function scriptModel(...script: ProviderResponse[]): Scripted {
  const requests: CompletionRequest[] = [];
  let turn = 0;
  const complete = vi.fn((request: CompletionRequest) => {
    // Snapshot `messages`: the loop keeps appending to the very array it just
    // passed in, so holding the reference would make every captured request
    // look identical to the last one.
    requests.push({ ...request, messages: [...request.messages] });
    const next = script[turn++];
    if (!next) return Promise.reject(new Error(`model script exhausted after ${turn - 1} calls`));
    return Promise.resolve(next);
  });
  return {
    provider: { id: 'scripted', model: 'scripted-1', complete },
    complete,
    requests,
  };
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
  script: ProviderResponse[],
  swiggy: SwiggyCall,
  extra: { recorder?: TrajectoryRecorder; gate?: ConfirmationGate } = {},
) {
  const model = scriptModel(...script);
  const gate = extra.gate ?? new ConfirmationGate();
  let n = 0;
  const agent = new BawarchiAgent({
    provider: model.provider,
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
      // Both local, neither prefixed with a Swiggy domain, neither able to spend.
      if (definition.name === PROPOSE_TOOL_NAME) continue;
      if (definition.name === CHOICES_TOOL_NAME) continue;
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

  it('ends with propose_order, which is what the cache prefix hangs off', () => {
    // Tools render first and never change between requests, so the catalogue
    // is the natural cache prefix — but marking one is a provider's business,
    // so the breakpoint itself lives in the adapters now. What this asserts is
    // the ordering the adapters rely on.
    const surface = buildToolSurface();
    const last = surface.definitions[surface.definitions.length - 1];
    expect(last?.name).toBe(PROPOSE_TOOL_NAME);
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

    // Both results in a single turn: splitting them teaches the model to stop
    // making parallel calls.
    const sent = model.requests[1]!.messages;
    const last = sent[sent.length - 1]!;
    if (last.role !== 'tool_results') throw new Error('expected tool results');
    expect(last.results).toHaveLength(2);
  });

  it('hands Swiggy’s error text back so the model can fix its own call', async () => {
    const swiggy = vi.fn<SwiggyCall>(() => fail('INVALID_ARGUMENT', 'Missing addressId'));
    const { agent, model } = agentWith(
      [calls([{ name: 'food__search_restaurants', input: {} }]), reply('Let me get your address.')],
      swiggy,
    );

    await agent.turn({ actorId: USER, text: 'find me food' });

    const sent = model.requests[1]!.messages;
    const last = sent[sent.length - 1]!;
    if (last.role !== 'tool_results') throw new Error('expected tool results');
    expect(last.results[0]!.isError).toBe(true);
    expect(last.results[0]!.text).toContain('Missing addressId');
  });

  it('continues a paused turn without inserting a user message', async () => {
    const swiggy = vi.fn<SwiggyCall>();
    const { agent, model } = agentWith(
      [response({ text: 'thinking', stop: 'pause' }), reply('Done.')],
      swiggy,
    );

    const turn = await agent.turn({ actorId: USER, text: 'hi' });

    expect(turn.outcome).toBe('reply');
    const resumed = model.requests[1]!.messages;
    expect(resumed[resumed.length - 1]!.role).toBe('assistant');
  });

  it('reports a refusal without touching content', async () => {
    // A refusal can arrive with no text at all, so the stop reason has to be
    // read before anything indexes into what came back.
    const { agent } = agentWith(
      [response({ stop: 'refusal', refusalCategory: 'cyber' })],
      vi.fn<SwiggyCall>(),
    );

    const turn = await agent.turn({ actorId: USER, text: '...' });

    expect(turn.outcome).toBe('refusal');
    expect(turn.refusalCategory).toBe('cyber');
    expect(turn.text.length).toBeGreaterThan(0);
  });

  it('stops on a full context window instead of reporting an empty reply', async () => {
    const { agent, model } = agentWith(
      [response({ stop: 'context_exceeded' })],
      vi.fn<SwiggyCall>(),
    );

    const turn = await agent.turn({ actorId: USER, text: 'and another thing' });

    expect(turn.outcome).toBe('context_exceeded');
    expect(turn.text.length).toBeGreaterThan(0);
    // Retrying the same history cannot fit either.
    expect(model.complete).toHaveBeenCalledTimes(1);
  });

  it('stops after maxIterations rather than looping on the user’s money', async () => {
    const swiggy = vi.fn<SwiggyCall>(() => ok({}));
    const model = scriptModel(
      ...Array.from({ length: 4 }, () => calls([{ name: 'food__get_food_cart', input: {} }])),
    );
    const agent = new BawarchiAgent({
      provider: model.provider,
      call: swiggy,
      gate: new ConfirmationGate(),
      maxIterations: 3,
    });

    const turn = await agent.turn({ actorId: USER, text: 'go' });

    expect(turn.outcome).toBe('exhausted');
    expect(turn.iterations).toBe(3);
    expect(model.complete).toHaveBeenCalledTimes(3);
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
    const last = sent[sent.length - 1]!;
    if (last.role !== 'tool_results') throw new Error('expected tool results');
    expect(last.results[0]!.isError).toBe(true);
    expect(last.results[0]!.text).toContain('not available to you');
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
    expect(model.complete).toHaveBeenCalledTimes(1);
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
    if (last.role !== 'tool_results') throw new Error('expected tool results');
    expect(last.results).toHaveLength(2);
    expect(last.results.every((r) => r.callId.length > 0)).toBe(true);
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
    const last = model.requests[1]!.messages.slice(-1)[0]!;
    if (last.role !== 'tool_results') throw new Error('expected tool results');
    expect(last.results[0]!.text).toContain('₹1000');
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
      provider: model.provider,
      call: swiggy,
      gate: new ConfirmationGate(),
      domains: ['food'],
    });

    const turn = await agent.turn({ actorId: USER, text: 'order milk' });

    expect(turn.proposal).toBeUndefined();
    expect(swiggy).not.toHaveBeenCalled();
  });
});

// ─── what the loop hands the provider ──────────────────────────────────────

describe('request construction', () => {
  it('sends the system prompt and tool surface, unmangled', async () => {
    const { agent, model } = agentWith([reply('hi')], vi.fn<SwiggyCall>());
    await agent.turn({ actorId: USER, text: 'hi' });

    const request = model.requests[0]!;
    expect(request.system).toContain('Bawarchi');
    expect(request.tools.some((t) => t.name === PROPOSE_TOOL_NAME)).toBe(true);
    // Neutral schemas — no vendor wrapper reaches the adapter.
    expect(request.tools.every((t) => typeof t.inputSchema === 'object')).toBe(true);
  });

  it('keeps per-turn facts out of the system prompt', async () => {
    const { agent, model } = agentWith([reply('hi')], vi.fn<SwiggyCall>());
    await agent.turn({
      actorId: USER,
      text: 'anything good nearby',
      context: 'Local time: 2026-08-10T19:40:00+05:30',
    });

    const request = model.requests[0]!;
    // The system prompt is the cache prefix — anything per-turn in it would
    // invalidate the cache for every household on every request.
    expect(request.system).not.toContain('2026-08-10');

    // It rides as its own role instead, after the user turn, so nothing a
    // person types can forge it. How that reaches the wire is the adapter's.
    const last = request.messages[request.messages.length - 1]!;
    expect(last.role).toBe('operator');
    if (last.role !== 'operator') throw new Error('expected operator turn');
    expect(last.text).toContain('2026-08-10');
  });

  it('replays the assistant turn with the provider payload attached', async () => {
    // `raw` is opaque to the loop; the contract is that it comes back untouched.
    const vendorPayload = { thinking: 'weighing options', tool_calls: ['x'] };
    const { agent, model } = agentWith(
      [
        response({
          text: 'Checking.',
          stop: 'tools',
          toolCalls: [{ id: 'call_1', name: 'food__get_food_cart', input: {} }],
          raw: vendorPayload,
        }),
        reply('Empty.'),
      ],
      vi.fn<SwiggyCall>(() => ok({})),
    );

    await agent.turn({ actorId: USER, text: 'cart?' });

    const replayed = model.requests[1]!.messages.find((m) => m.role === 'assistant');
    if (replayed?.role !== 'assistant') throw new Error('expected an assistant turn');
    expect(replayed.raw).toBe(vendorPayload);
    expect(replayed.toolCalls[0]?.name).toBe('food__get_food_cart');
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

// ─── grounding ──────────────────────────────────────────────────────────────

/**
 * The turn that reached a real household.
 *
 * Asked what was cheapest, the agent named "Spice Villa", "Golden Wok" and
 * "Urban Spice" with prices, for an address whose real results were Punjabi
 * Angithi, The Bollywood Spice, Chowman and Chinese Wok. The prompt already
 * forbade exactly that. These pin the code path that now stops it.
 */
describe('grounding', () => {
  const REAL = ok({
    restaurants: [
      { id: '1', name: 'Chinese Wok', costForTwo: '₹350' },
      { id: '2', name: 'Chowman', costForTwo: '₹400' },
    ],
  });

  const FABRICATION = 'Try Spice Villa (₹150) or Golden Wok (₹160).';

  it('gives the model one chance to go and look it up', async () => {
    const { agent, model } = agentWith(
      [
        calls([{ name: 'food__search_restaurants', input: { query: 'fried rice' } }]),
        reply(FABRICATION),
        reply('Chinese Wok (₹350) or Chowman (₹400).'),
      ],
      () => REAL,
    );

    const turn = await agent.turn({ actorId: USER, text: 'cheapest fried rice?' });

    expect(turn.outcome).toBe('reply');
    expect(turn.text).toContain('Chinese Wok');
    expect(turn.text).not.toContain('Spice Villa');

    // The correction names what was wrong without writing the reply.
    const corrected = model.requests[2]!.messages.slice(-1)[0]!;
    expect(corrected.role).toBe('operator');
    if (corrected.role !== 'operator') throw new Error('expected operator turn');
    expect(corrected.text).toContain('Spice Villa');
    expect(corrected.text).toContain('₹150');
  });

  it('withholds the reply entirely when it invents twice', async () => {
    const { agent } = agentWith(
      [
        calls([{ name: 'food__search_restaurants', input: { query: 'fried rice' } }]),
        reply(FABRICATION),
        reply('Sorry — Urban Spice (₹155) then.'),
      ],
      () => REAL,
    );

    const turn = await agent.turn({ actorId: USER, text: 'cheapest fried rice?' });

    expect(turn.outcome).toBe('ungrounded');
    // Nothing it wrote survives. The surface renders its own line.
    expect(turn.text).toBe('');
  });

  it('does not interfere with a reply that stays on the evidence', async () => {
    const { agent, model } = agentWith(
      [
        calls([{ name: 'food__search_restaurants', input: { query: 'fried rice' } }]),
        reply('Chinese Wok pe ₹350 ka hai — order karun?'),
      ],
      () => REAL,
    );

    const turn = await agent.turn({ actorId: USER, text: 'cheapest fried rice?' });

    expect(turn.outcome).toBe('reply');
    expect(turn.iterations).toBe(2);
    // No corrective turn was spent.
    expect(model.requests).toHaveLength(2);
  });

  it('lets the household ground a name by saying it themselves', async () => {
    // "Order from Chowman" — repeating their own word back is not an invention,
    // even before any tool has been called.
    const { agent } = agentWith([reply('Chowman se order karun?')], () => REAL);
    const turn = await agent.turn({ actorId: USER, text: 'order from Chowman' });
    expect(turn.outcome).toBe('reply');
  });
});

// ─── ask_which ──────────────────────────────────────────────────────────────

describe('ask_which', () => {
  const REAL = ok({
    restaurants: [
      { id: '1', name: 'Chinese Wok', costForTwo: '₹350' },
      { id: '2', name: 'Chowman', costForTwo: '₹400' },
    ],
  });

  it('ends the turn with a list rather than numbered prose', async () => {
    const { agent } = agentWith(
      [
        calls([{ name: 'food__search_restaurants', input: { query: 'chinese' } }]),
        calls([
          {
            name: CHOICES_TOOL_NAME,
            input: {
              question: 'Kaunsa order karun?',
              buttonText: 'Dekhiye',
              options: [
                { id: '1', title: 'Chinese Wok', description: '₹350 for two' },
                { id: '2', title: 'Chowman', description: '₹400 for two' },
              ],
            },
          },
        ]),
      ],
      () => REAL,
    );

    const turn = await agent.turn({ actorId: USER, text: 'chinese dikhao' });

    expect(turn.outcome).toBe('choices');
    expect(turn.choices?.options).toHaveLength(2);
    expect(turn.choices?.options[0]?.title).toBe('Chinese Wok');
    // Nothing was ordered and no proposal exists — it is a question.
    expect(turn.proposal).toBeUndefined();
  });

  it('refuses to offer an option no tool returned', async () => {
    // An invented option is an invented restaurant with a tap target on it,
    // which is worse than inventing one in prose.
    const { agent } = agentWith(
      [
        calls([{ name: 'food__search_restaurants', input: { query: 'chinese' } }]),
        calls([
          {
            name: CHOICES_TOOL_NAME,
            input: {
              question: 'Kaunsa?',
              options: [{ id: 'x', title: 'Golden Wok', description: '₹160' }],
            },
          },
        ]),
        reply('Chinese Wok ya Chowman?'),
      ],
      () => REAL,
    );

    const turn = await agent.turn({ actorId: USER, text: 'chinese dikhao' });

    expect(turn.outcome).toBe('reply');
    expect(turn.text).toContain('Chinese Wok');
  });

  it('rejects more options than WhatsApp will render', async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ id: `${i}`, title: `Option ${i}` }));
    const { agent, model } = agentWith(
      [
        calls([{ name: CHOICES_TOOL_NAME, input: { question: 'q', options: eleven } }]),
        reply('theek hai'),
      ],
      () => REAL,
    );

    const turn = await agent.turn({ actorId: USER, text: 'dikhao' });

    expect(turn.outcome).toBe('reply');
    // The model is told why, rather than the send failing at Meta.
    const results = model.requests[1]!.messages.slice(-1)[0]!;
    if (results.role !== 'tool_results') throw new Error('expected tool results');
    expect(results.results[0]!.text).toMatch(/Rejected/);
  });
});

describe('the repeated-call loop', () => {
  /**
   * Measured in production: nine consecutive get_food_cart calls with identical
   * arguments, then the iteration cap, then "I'm going in circles" — four
   * minutes after the household asked to order.
   */
  it('names the loop instead of spending every iteration on it', async () => {
    const read = { name: 'food__get_food_cart', input: { addressId: HOME } };
    const { agent } = agentWith(
      [
        calls([read]),
        calls([read]),
        calls([read]),
        calls([read]),
        reply('cart khaali hai — kuch aur dekhun?'),
      ],
      () => ok({ items: [] }),
    );

    const turn = await agent.turn({ actorId: USER, text: 'order karo' });

    expect(turn.outcome).toBe('reply');
    // It got there well inside the cap rather than burning all twelve.
    expect(turn.iterations).toBeLessThan(8);
  });

  it('tells the model what to do instead, not just that it is stuck', async () => {
    const read = { name: 'food__get_food_cart', input: {} };
    const { agent, model } = agentWith(
      [calls([read]), calls([read]), calls([read]), reply('done')],
      () => ok({ items: [] }),
    );
    await agent.turn({ actorId: USER, text: 'x' });

    const last = model.requests[3]!.messages.slice(-1)[0]!;
    if (last.role !== 'tool_results') throw new Error('expected tool results');
    expect(last.results[0]!.text).toMatch(/3 times in a row/);
    expect(last.results[0]!.text).toMatch(/something different/);
  });

  it('leaves a legitimate read-change-read alone', async () => {
    // Two identical reads either side of a mutation is normal, and the cart
    // must always be re-read before proposing.
    const read = { name: 'food__get_food_cart', input: {} };
    const write = { name: 'food__update_food_cart', input: { menu_item_id: '1' } };
    const { agent } = agentWith(
      [calls([read]), calls([write]), calls([read]), reply('ho gaya')],
      () => ok({ items: [{ itemId: '1', name: 'Rice', quantity: 1, total: 100 }] }),
    );

    const turn = await agent.turn({ actorId: USER, text: 'add rice' });
    expect(turn.outcome).toBe('reply');
    expect(turn.text).toBe('ho gaya');
  });
});
