import { randomUUID } from 'node:crypto';
import {
  DISH_ROWS_NOTE,
  FALSE_PLACEMENT_CORRECTION,
  MISSING_CARD_CORRECTION,
  claimsACardThatDoesNotExist,
  claimsAnOrderWasPlaced,
  groundingCorrection,
  looksLikeDishRows,
  ungroundedClaims,
} from './grounding.js';
import { z } from 'zod';
import type { SwiggyDomain, SwiggyResult } from '@bawarchi/swiggy-kit';
import { foodCartToSnapshot, instamartCartToSnapshot } from './cart.js';
import type { ConfirmationGate } from './gate.js';
import { createProposal } from './proposal.js';
import type { CartSnapshot, ProposedAction } from './proposal.js';
import { BAWARCHI_SYSTEM_PROMPT } from './prompt.js';
import {
  FORBIDDEN_TOOLS,
  CHOICES_TOOL_NAME,
  PROPOSE_TOOL_NAME,
  buildToolSurface,
  parseExposedName,
} from './tools.js';
import type { LocalTool, ToolSurface } from './tools.js';
import type {
  ModelProvider,
  ProviderMessage,
  ProviderUsage,
  ToolCall,
  ToolResult,
} from './provider/types.js';
import { FOOD_CART_CAP_PAISE, INSTAMART_MINIMUM_PAISE } from './trajectory.js';
import type { TrajectoryRecorder } from './trajectory.js';

/**
 * The agent loop.
 *
 * A hand-written loop rather than the SDK's tool runner, for one reason: this
 * loop is the audit boundary. Every dispatch passes a denylist, every call
 * lands in the trajectory, and `propose_order` stops the turn dead rather than
 * feeding a result back for the model to act on. Those are properties of the
 * loop itself, and they are easier to read — and to test — when the loop is
 * right here.
 *
 * The shape is otherwise conventional: call, append the assistant turn whole
 * (with the provider's own payload attached, so multi-turn continuity holds),
 * run every requested tool, send all results back together, repeat.
 *
 * It talks to `ModelProvider`, not to a vendor SDK. That is what lets the
 * provider change without touching any of the properties above — the denylist,
 * the turn-ending propose, and the trajectory are all enforced here, and none
 * of them are about whose model is answering.
 */

export type SwiggyCall = (
  domain: SwiggyDomain,
  tool: string,
  args: Record<string, unknown>,
) => Promise<SwiggyResult<unknown>>;

/**
 * The output cap. On reasoning models this covers reasoning and reply together,
 * so a tight value truncates mid-sentence rather than saving money.
 */
const DEFAULT_MAX_TOKENS = 16_000;

/**
 * Turns here are short chains of tool calls, and the user is watching a phone.
 * This is a latency choice, not a measured one — sweep it per surface before
 * treating it as settled.
 */
const DEFAULT_EFFORT = 'medium' as const;

/**
 * Enough for search → menu → cart → re-read → propose, with room to recover
 * from a couple of bad calls. Past that the model is lost, and looping is
 * costing the user money without getting closer.
 */
/**
 * How many model turns before the loop is abandoned.
 *
 * Twenty-four, raised from twelve, because twelve was not a safety limit — it
 * was below the honest cost of the product's main job. Building a basket from a
 * recipe is one search per ingredient, and a fifteen-ingredient reel needs
 * fifteen searches plus an address lookup, a cart write and a read. That ran out
 * of iterations *after* doing the work correctly and told the household "I'm
 * going in circles", which was true of nothing except the counter.
 *
 * The runaway case this protects against is handled better and earlier by the
 * repeated-call check below, which names an actual loop after three identical
 * calls rather than waiting for a budget to drain.
 */
const DEFAULT_MAX_ITERATIONS = 24;

/**
 * How many identical calls in a row before the loop is named.
 *
 * Three, because two can be legitimate — read a cart, change it, read it back.
 * A third identical read with the same arguments is not gathering information.
 */
const REPEAT_LIMIT = 3;

export interface AgentOptions {
  /** Whoever is answering. See `ModelProvider`. */
  provider: ModelProvider;
  call: SwiggyCall;
  gate: ConfirmationGate;
  maxTokens?: number;
  effort?: 'low' | 'medium' | 'high';
  maxIterations?: number;
  domains?: readonly SwiggyDomain[];
  /** Tools served from our own state — the pantry. See `LocalTool`. */
  localTools?: readonly LocalTool[];
  systemPrompt?: string;
  recorder?: TrajectoryRecorder;
  /**
   * Where a grounding block is reported. Defaults to console.
   *
   * Not optional in practice: the first time this fired in production it
   * withheld a reply and left no trace of what it had objected to, which is
   * the same "healthy everywhere, broken somewhere" shape the webhook bugs
   * had. What it logs is model output, never household data.
   */
  log?: (line: string) => void;
  now?: () => number;
  newProposalId?: () => string;
  proposalTtlMs?: number;
}

export interface TurnInput {
  /** Who is speaking. Binds any proposal this turn creates. */
  actorId: string;
  text: string;
  /** Prior turns, as returned by the last `AgentTurn`. */
  history?: readonly ProviderMessage[];
  /** Per-turn facts — see `renderContext`. */
  context?: string;
}

export type TurnOutcome =
  | 'reply'
  /**
   * The reply named something no tool returned, twice. Nothing is sent as
   * written — see `grounding.ts` for why this is a code path and not a prompt
   * rule.
   */
  | 'ungrounded'
  /** The model asked the household to pick one of several. Nothing ordered. */
  | 'choices'
  /** A proposal is waiting on the user. Nothing has been ordered. */
  | 'proposal'
  /** Safety classifiers declined. Nothing was produced. */
  | 'refusal'
  /** Ran out of output budget mid-answer. Raise `maxTokens` or retry. */
  | 'truncated'
  /**
   * The conversation no longer fits. Distinct from `truncated` because the fix
   * is different: compact or drop history, not raise `maxTokens`.
   */
  | 'context_exceeded'
  /** Hit `maxIterations` still calling tools. */
  | 'exhausted';

/** Re-exported under the loop's own name; the shape is the provider's. */
export type TurnUsage = ProviderUsage;

export interface AgentTurn {
  outcome: TurnOutcome;
  /** What to send the user. Empty only when the model produced no text. */
  text: string;
  /** Present iff `outcome === 'proposal'`. Already registered with the gate. */
  proposal?: ProposedAction;
  /** Present iff `outcome === 'choices'`. Rendered as a WhatsApp list. */
  choices?: AgentChoices;
  /** Full history including this turn. Persist it; pass it back next time. */
  messages: ProviderMessage[];
  usage: TurnUsage;
  iterations: number;
  /** Set on refusal, when the API reports one. */
  refusalCategory?: string;
}

export interface AgentChoices {
  question: string;
  buttonText: string;
  options: Array<{ id: string; title: string; description?: string }>;
}

/**
 * Meta's limits, enforced here rather than hoped for.
 *
 * Exceeding any of them rejects the whole message, so a long restaurant name
 * has to truncate rather than cost the send. Ten rows, 24 and 72 characters.
 */
const choicesArgsSchema = z.object({
  question: z.string().min(1).max(1_024),
  buttonText: z.string().min(1).max(20).optional(),
  options: z
    .array(
      z.object({
        id: z.string().min(1).max(200),
        title: z.string().min(1).max(200),
        description: z.string().max(300).optional(),
      }),
    )
    .min(1)
    .max(10),
});

const proposeArgsSchema = z.object({
  domain: z.enum(['food', 'instamart']),
  addressId: z.string().min(1),
  summary: z.string().min(1).max(240),
});

export class BawarchiAgent {
  private readonly surface: ToolSurface;
  private readonly maxTokens: number;
  private readonly effort: 'low' | 'medium' | 'high';
  private readonly maxIterations: number;
  private readonly systemPrompt: string;
  private readonly now: () => number;
  private readonly newProposalId: () => string;

  constructor(private readonly options: AgentOptions) {
    this.surface = buildToolSurface({
      ...(options.domains ? { domains: options.domains } : {}),
      ...(options.localTools ? { localTools: options.localTools } : {}),
    });
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.effort = options.effort ?? DEFAULT_EFFORT;
    this.maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.systemPrompt = options.systemPrompt ?? BAWARCHI_SYSTEM_PROMPT;
    this.now = options.now ?? Date.now;
    this.newProposalId = options.newProposalId ?? randomUUID;
  }

  /** Which model answered. Recorded so a run is reproducible. */
  get model(): string {
    return `${this.options.provider.id}/${this.options.provider.model}`;
  }

  get toolSurface(): ToolSurface {
    return this.surface;
  }

  async turn(input: TurnInput): Promise<AgentTurn> {
    const messages: ProviderMessage[] = [...(input.history ?? [])];
    this.appendUserTurn(messages, input);

    const usage: TurnUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    };

    // What the turn is allowed to assert. Tool results, plus what the household
    // itself said — if they name the restaurant, repeating it back is grounded.
    // Repeated identical calls, for the loop-breaker below.
    const recentCalls: string[] = [];
    const evidence: string[] = [input.text];
    if (input.context) evidence.push(input.context);
    // Earlier turns count. Evidence was per-turn, so a cart total the agent had
    // read and shown a minute ago looked invented the moment it was mentioned
    // again — ₹421 was flagged on the turn *after* the card that stated it.
    for (const message of input.history ?? []) {
      if (message.role === 'tool_results') {
        for (const result of message.results) evidence.push(result.text);
      } else if (message.role === 'assistant' || message.role === 'user') {
        evidence.push(message.text);
      }
    }
    let groundingRetried = false;
    let cardRetried = false;
    let cardOffered = false;
    let placementRetried = false;

    for (let iteration = 1; iteration <= this.maxIterations; iteration += 1) {
      const response = await this.options.provider.complete({
        system: this.systemPrompt,
        tools: this.surface.definitions,
        messages,
        maxTokens: this.maxTokens,
        effort: this.effort,
      });

      usage.inputTokens += response.usage.inputTokens;
      usage.outputTokens += response.usage.outputTokens;
      usage.cachedInputTokens += response.usage.cachedInputTokens;
      usage.cacheWriteTokens += response.usage.cacheWriteTokens;

      // Append whole, before inspecting anything. `raw` carries whatever the
      // provider needs replayed — Anthropic's thinking blocks, OpenAI's
      // tool_calls — and the loop never looks inside it.
      messages.push({
        role: 'assistant',
        text: response.text,
        toolCalls: response.toolCalls,
        raw: response.raw,
      });

      // Checked before reading text: on a refusal there may be none.
      if (response.stop === 'refusal') {
        const text = 'I can’t help with that one.';
        this.recordOutbound(text);
        return {
          outcome: 'refusal',
          text,
          messages,
          usage,
          iterations: iteration,
          ...(response.refusalCategory ? { refusalCategory: response.refusalCategory } : {}),
        };
      }

      // A provider-side tool loop paused. Re-send as-is; adding a user message
      // here would be read as a new instruction.
      if (response.stop === 'pause') continue;

      const said = response.text.trim();

      if (response.stop === 'truncated') {
        this.recordOutbound(said);
        return { outcome: 'truncated', text: said, messages, usage, iterations: iteration };
      }

      if (response.stop === 'context_exceeded') {
        // Nothing useful was produced and retrying the same history cannot
        // help, so stop rather than burning another request on it.
        const text = 'This conversation has got too long for me — let’s start fresh.';
        this.recordOutbound(text);
        return { outcome: 'context_exceeded', text, messages, usage, iterations: iteration };
      }

      if (response.stop !== 'tools' || response.toolCalls.length === 0) {
        // Last gate before a person reads it. The prompt already forbids
        // asserting what no tool returned; it did not hold, so this checks.
        // Claiming an order exists. The agent cannot place one, so this is
        // always false when it appears — and it is the claim that ends the
        // conversation, because nobody chases an order they think was placed.
        if (said && !placementRetried && claimsAnOrderWasPlaced(said)) {
          placementRetried = true;
          messages.push({ role: 'operator', text: FALSE_PLACEMENT_CORRECTION });
          continue;
        }

        // Pointing at a card it never sent. One correction, then let it
        // through — a reply that merely mentions confirming is worth far less
        // harm than a turn that never ends.
        if (said && !cardOffered && !cardRetried && claimsACardThatDoesNotExist(said)) {
          cardRetried = true;
          messages.push({ role: 'operator', text: MISSING_CARD_CORRECTION });
          continue;
        }

        const claims = said ? ungroundedClaims(said, evidence) : [];
        if (claims.length > 0) {
          const report = claims.map((c) => `${c.kind}:${c.text}`).join(', ');
          (this.options.log ?? ((l: string) => console.log(l)))(
            JSON.stringify({
              ts: new Date(this.now()).toISOString(),
              event: 'grounding_block',
              stage: groundingRetried ? 'withheld' : 'corrected',
              claims: report,
            }),
          );
          if (!groundingRetried) {
            // One chance to go and look it up. The correction names the claims
            // but does not write the reply, so the model either calls the tool
            // or says it could not find it.
            groundingRetried = true;
            messages.push({ role: 'operator', text: groundingCorrection(claims) });
            continue;
          }
          // It said it twice. Nothing goes out as written — the surface renders
          // its own apology, because inventing a restaurant is worse than
          // answering nothing.
          return { outcome: 'ungrounded', text: '', messages, usage, iterations: iteration };
        }
        this.recordOutbound(said);
        return { outcome: 'reply', text: said, messages, usage, iterations: iteration };
      }

      const results: ToolResult[] = [];
      let proposal: ProposedAction | undefined;
      let choices: AgentChoices | undefined;

      for (const use of response.toolCalls) {
        if (use.name === PROPOSE_TOOL_NAME) {
          const outcome = await this.propose(use.input, input.actorId);
          results.push(toolResult(use.id, outcome.text, outcome.proposal === undefined));
          if (outcome.proposal) proposal = outcome.proposal;
          cardOffered = true;
          continue;
        }
        if (use.name === CHOICES_TOOL_NAME) {
          const parsed = choicesArgsSchema.safeParse(use.input);
          if (!parsed.success) {
            results.push(
              toolResult(
                use.id,
                `Rejected: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
                true,
              ),
            );
            continue;
          }
          choices = {
            question: parsed.data.question,
            buttonText: parsed.data.buttonText ?? 'Choose',
            options: parsed.data.options.map((o) => ({
              id: o.id,
              title: o.title,
              ...(o.description !== undefined ? { description: o.description } : {}),
            })),
          };
          results.push(toolResult(use.id, 'Asked. Wait for their choice.', false));
          continue;
        }
        // A model that reads the same thing over and over is stuck, and the
        // iteration cap turns that into "I'm going in circles" several minutes
        // later. Measured: nine consecutive get_food_cart calls with nothing
        // changing between them, then the cap. Naming it early gives the model
        // a chance to do something else while it still has iterations left.
        const signature = `${use.name}:${JSON.stringify(use.input ?? {})}`;
        recentCalls.push(signature);
        const consecutive = countTrailing(recentCalls, signature);
        if (consecutive >= REPEAT_LIMIT) {
          results.push(
            toolResult(
              use.id,
              `You have called ${use.name} with these exact arguments ${consecutive} times ` +
                `in a row and the result has not changed. It will not change by asking again. ` +
                `Either do something different — a different tool, different arguments — or ` +
                `tell the household plainly what you are stuck on and what you need from them.`,
              true,
            ),
          );
          continue;
        }
        results.push(await this.dispatch(use));
      }

      // Results go back even when we are about to stop: leaving a call
      // unanswered makes the stored history invalid for the next turn, and
      // OpenAI rejects the request outright.
      // Failures count as evidence too. A refusal carries the numbers that
      // explain it — "that comes to ₹1000, Food orders must stay under that" —
      // and excluding them meant the model could not quote the reason its own
      // tool gave, which the grounding check then read as an invention.
      for (const result of results) evidence.push(result.text);
      messages.push({ role: 'tool_results', results });

      if (choices && !proposal) {
        // Same shape as a proposal: the turn ends because the next move is the
        // household's. The question itself is grounded-checked like any reply.
        const claims = ungroundedClaims(
          `${choices.question} ${choices.options.map((o) => `${o.title} ${o.description ?? ''}`).join(' ')}`,
          evidence,
        );
        if (claims.length === 0) {
          this.recordOutbound(choices.question);
          return { outcome: 'choices', text: said, choices, messages, usage, iterations: iteration };
        }
        // An invented option is an invented restaurant with a tap target on it.
        messages.push({ role: 'operator', text: groundingCorrection(claims) });
        continue;
      }

      if (proposal) {
        this.recordOutbound(said || proposal.summary);
        return {
          outcome: 'proposal',
          text: said,
          proposal,
          messages,
          usage,
          iterations: iteration,
        };
      }
    }

    const text =
      'I’m going in circles on this one — could you tell me what you’d like me to do next?';
    this.recordOutbound(text);
    return { outcome: 'exhausted', text, messages, usage, iterations: this.maxIterations };
  }

  // ─── tool dispatch ────────────────────────────────────────────────────────

  private async dispatch(use: ToolCall): Promise<ToolResult> {
    // Local tools first. They never reach Swiggy, so the domain/denylist
    // machinery below has nothing to say about them — and `buildToolSurface`
    // has already refused any local name that collides with a Swiggy tool or
    // sits on the denylist.
    const local = this.surface.resolveLocal(use.name);
    if (local) {
      try {
        const text = await local.run(use.input);
        this.options.recorder?.record({
          kind: 'tool_call',
          tool: use.name,
          domain: 'food',
          args: {},
          status: 'ok',
        });
        return toolResult(use.id, text, false);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.options.recorder?.record({
          kind: 'tool_call',
          tool: use.name,
          domain: 'food',
          args: {},
          status: 'error',
          errorCode: 'LOCAL_TOOL_FAILED',
          retriable: false,
        });
        return toolResult(use.id, message, true);
      }
    }

    const parsed = parseExposedName(use.name);

    // The denylist is consulted on the raw name, before resolution. A tool that
    // was never in `definitions` should still be refused here rather than
    // falling through as "unknown" — the distinction is what a reviewer needs
    // to see if it ever fires.
    if (parsed && FORBIDDEN_TOOLS.has(parsed.tool)) {
      this.options.recorder?.record({
        kind: 'tool_call',
        tool: parsed.tool,
        domain: parsed.domain === 'instamart' ? 'instamart' : 'food',
        args: {},
        status: 'error',
        errorCode: 'FORBIDDEN_TOOL',
        retriable: false,
      });
      return toolResult(
        use.id,
        `${parsed.tool} is not available to you. Orders and payments go through ` +
          `${PROPOSE_TOOL_NAME} and the user's confirmation, never a tool call.`,
        true,
      );
    }

    const target = this.surface.resolve(use.name);
    if (!target) {
      return toolResult(use.id, `Unknown tool: ${use.name}`, true);
    }

    const args = isRecord(use.input) ? use.input : {};
    const result = await this.options.call(target.domain, target.tool, args);

    this.recordCall(target.domain, target.tool, args, result);

    if (!result.ok) {
      // Swiggy's own text, minus the boilerplate. The model reads it and
      // usually fixes the call — which is why we hand it back rather than
      // flattening every failure to "error".
      return toolResult(use.id, result.error.message, true);
    }
    const payload = JSON.stringify(result.data ?? result.message);
    // `search_restaurants` answers a dish query with dish rows and says nothing
    // about having done so. Left unannotated, the model reads them as
    // restaurants and shows a household a list of menu-item ids.
    if (target.tool === 'search_restaurants' && looksLikeDishRows(result.data)) {
      return toolResult(use.id, `${payload}\n\n${DISH_ROWS_NOTE}`, false);
    }
    return toolResult(use.id, payload, false);
  }

  // ─── proposing ────────────────────────────────────────────────────────────

  /**
   * Turn the model's request into a proposal the gate will accept.
   *
   * The model's arguments are treated as a *pointer* to a cart, never as a
   * description of one. Everything the user is asked to agree to — items,
   * quantities, total — is read here, from the server, at this moment.
   */
  private async propose(
    rawArgs: unknown,
    actorId: string,
  ): Promise<{ proposal?: ProposedAction; text: string }> {
    const parsed = proposeArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return { text: `Rejected: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
    }
    const { domain, addressId, summary } = parsed.data;

    if (!this.surface.domains.includes(domain)) {
      return { text: `Rejected: ${domain} is not available in this conversation.` };
    }

    const cartTool = domain === 'food' ? 'get_food_cart' : 'get_cart';
    const cartArgs = domain === 'food' ? { addressId } : {};
    const read = await this.options.call(domain, cartTool, cartArgs);
    this.recordCall(domain, cartTool, cartArgs, read);

    if (!read.ok) {
      return { text: `Could not read the cart: ${read.error.message}` };
    }

    const cart: CartSnapshot | undefined =
      domain === 'food'
        ? foodCartToSnapshot(read.data)
        : instamartCartToSnapshot(read.data, addressId);

    if (!cart) {
      return { text: 'The cart is empty. Add items before proposing.' };
    }

    // Server rules, enforced before the user is asked rather than after. A yes
    // spent on a cart the server will reject is a yes wasted.
    if (domain === 'food' && cart.totalPaise >= FOOD_CART_CAP_PAISE) {
      return {
        text:
          `Rejected: the cart is at ₹${(cart.totalPaise / 100).toFixed(0)} and Food orders ` +
          'must stay under ₹1000. Tell the user and drop something before proposing again.',
      };
    }
    if (domain === 'instamart' && cart.totalPaise < INSTAMART_MINIMUM_PAISE) {
      return {
        text:
          `Rejected: the cart is at ₹${(cart.totalPaise / 100).toFixed(0)} and Instamart ` +
          'needs ₹99. Add something before proposing again.',
      };
    }

    const proposal = createProposal({
      id: this.newProposalId(),
      actorId,
      kind: domain === 'food' ? 'food_order' : 'instamart_order',
      summary,
      addressId,
      cart,
      now: this.now(),
      ...(this.options.proposalTtlMs !== undefined ? { ttlMs: this.options.proposalTtlMs } : {}),
    });
    this.options.gate.propose(proposal);
    this.options.recorder?.record({
      kind: 'proposal',
      proposalId: proposal.id,
      cartHash: proposal.cartHash,
      totalPaise: cart.totalPaise,
    });

    return {
      proposal,
      text: 'Confirmation card sent. Wait for the user to answer; do not call anything else.',
    };
  }

  // ─── bookkeeping ──────────────────────────────────────────────────────────

  private appendUserTurn(messages: ProviderMessage[], input: TurnInput): void {
    messages.push({ role: 'user', text: input.text });

    const context = input.context?.trim();
    if (context) {
      // Operator channel, as its own role: unlike text inside a user turn,
      // nothing a person types can forge it. How that reaches the model —
      // a system message in place, or folded into the user turn on providers
      // without one — is the adapter's problem, not the loop's.
      messages.push({ role: 'operator', text: context });
    }

    this.options.recorder?.record({ kind: 'message', direction: 'in', text: input.text });
  }

  private recordCall(
    domain: SwiggyDomain,
    tool: string,
    args: Record<string, unknown>,
    result: SwiggyResult<unknown>,
  ): void {
    const recorder = this.options.recorder;
    if (!recorder) return;

    const observed = result.ok ? observeCart(domain, tool, result.data) : {};
    recorder.record({
      kind: 'tool_call',
      tool,
      domain,
      args,
      status: result.ok ? 'ok' : 'error',
      ...(result.ok
        ? {}
        : { errorCode: result.error.code, retriable: result.error.retriable }),
      ...observed,
    });
  }

  private recordOutbound(text: string): void {
    if (text.length === 0) return;
    this.options.recorder?.record({ kind: 'message', direction: 'out', text });
  }
}

/**
 * Cart facts the trajectory linter needs.
 *
 * Without these the sequence rules cannot see totals or restaurant switches,
 * and `checkInvariants` degrades to checking ordering alone.
 */
function observeCart(
  domain: SwiggyDomain,
  tool: string,
  data: unknown,
): { cartTotalPaise?: number; restaurantId?: string } {
  if (tool !== 'get_food_cart' && tool !== 'get_cart') return {};
  const cart = domain === 'food' ? foodCartToSnapshot(data) : instamartCartToSnapshot(data);
  if (!cart) return { cartTotalPaise: 0 };
  return {
    cartTotalPaise: cart.totalPaise,
    ...(cart.restaurantId !== undefined ? { restaurantId: cart.restaurantId } : {}),
  };
}

function countTrailing(values: readonly string[], value: string): number {
  let n = 0;
  for (let i = values.length - 1; i >= 0 && values[i] === value; i -= 1) n += 1;
  return n;
}

function toolResult(callId: string, text: string, isError: boolean): ToolResult {
  return { callId, text, isError };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
