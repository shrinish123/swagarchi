import { randomUUID } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { SwiggyDomain, SwiggyResult } from '@bawarchi/swiggy-kit';
import { foodCartToSnapshot, instamartCartToSnapshot } from './cart.js';
import type { ConfirmationGate } from './gate.js';
import { createProposal } from './proposal.js';
import type { CartSnapshot, ProposedAction } from './proposal.js';
import { BAWARCHI_SYSTEM_PROMPT } from './prompt.js';
import {
  FORBIDDEN_TOOLS,
  PROPOSE_TOOL_NAME,
  buildToolSurface,
  parseExposedName,
} from './tools.js';
import type { LocalTool, ToolSurface } from './tools.js';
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
 * (thinking blocks included, so multi-turn continuity holds), run every
 * requested tool, send all results back in a single user message, repeat.
 */

export type SwiggyCall = (
  domain: SwiggyDomain,
  tool: string,
  args: Record<string, unknown>,
) => Promise<SwiggyResult<unknown>>;

/** Models that accept a mid-conversation `role: "system"` message. */
const MID_TURN_SYSTEM_MODELS = [
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-fable-5',
  'claude-mythos-5',
];

export const DEFAULT_MODEL = 'claude-opus-5';

/**
 * `max_tokens` caps thinking and reply together, and thinking is on by default
 * on Opus 5 — a tight cap here truncates mid-sentence rather than saving money.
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
const DEFAULT_MAX_ITERATIONS = 12;

export interface AgentOptions {
  anthropic: Anthropic;
  call: SwiggyCall;
  gate: ConfirmationGate;
  model?: string;
  maxTokens?: number;
  effort?: NonNullable<Anthropic.OutputConfig['effort']>;
  maxIterations?: number;
  domains?: readonly SwiggyDomain[];
  /** Tools served from our own state — the pantry. See `LocalTool`. */
  localTools?: readonly LocalTool[];
  systemPrompt?: string;
  recorder?: TrajectoryRecorder;
  now?: () => number;
  newProposalId?: () => string;
  proposalTtlMs?: number;
  /**
   * Override the mid-conversation-system-message decision. Defaults to whether
   * `model` is known to support it; when false, per-turn context is folded
   * into the user message instead.
   */
  midTurnSystemMessages?: boolean;
}

export interface TurnInput {
  /** Who is speaking. Binds any proposal this turn creates. */
  actorId: string;
  text: string;
  /** Prior turns, as returned by the last `AgentTurn`. */
  history?: readonly Anthropic.MessageParam[];
  /** Per-turn facts — see `renderContext`. */
  context?: string;
}

export type TurnOutcome =
  | 'reply'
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

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface AgentTurn {
  outcome: TurnOutcome;
  /** What to send the user. Empty only when the model produced no text. */
  text: string;
  /** Present iff `outcome === 'proposal'`. Already registered with the gate. */
  proposal?: ProposedAction;
  /** Full history including this turn. Persist it; pass it back next time. */
  messages: Anthropic.MessageParam[];
  usage: TurnUsage;
  iterations: number;
  /** Set on refusal, when the API reports one. */
  refusalCategory?: string;
}

const proposeArgsSchema = z.object({
  domain: z.enum(['food', 'instamart']),
  addressId: z.string().min(1),
  summary: z.string().min(1).max(240),
});

export class BawarchiAgent {
  private readonly surface: ToolSurface;
  private readonly model: string;
  private readonly maxTokens: number;
  private readonly effort: NonNullable<Anthropic.OutputConfig['effort']>;
  private readonly maxIterations: number;
  private readonly systemPrompt: string;
  private readonly now: () => number;
  private readonly newProposalId: () => string;
  private readonly midTurnSystem: boolean;

  constructor(private readonly options: AgentOptions) {
    this.surface = buildToolSurface({
      ...(options.domains ? { domains: options.domains } : {}),
      ...(options.localTools ? { localTools: options.localTools } : {}),
    });
    this.model = options.model ?? DEFAULT_MODEL;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.effort = options.effort ?? DEFAULT_EFFORT;
    this.maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    this.systemPrompt = options.systemPrompt ?? BAWARCHI_SYSTEM_PROMPT;
    this.now = options.now ?? Date.now;
    this.newProposalId = options.newProposalId ?? randomUUID;
    this.midTurnSystem =
      options.midTurnSystemMessages ??
      MID_TURN_SYSTEM_MODELS.some((known) => this.model.startsWith(known));
  }

  get toolSurface(): ToolSurface {
    return this.surface;
  }

  async turn(input: TurnInput): Promise<AgentTurn> {
    const messages: Anthropic.MessageParam[] = [...(input.history ?? [])];
    this.appendUserTurn(messages, input);

    const usage: TurnUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };

    for (let iteration = 1; iteration <= this.maxIterations; iteration += 1) {
      const response = await this.options.anthropic.messages.create({
        model: this.model,
        max_tokens: this.maxTokens,
        system: [
          {
            type: 'text',
            text: this.systemPrompt,
            // Frozen for the life of the process, and identical across users —
            // so this breakpoint caches the tool catalogue plus the prompt for
            // everyone, not just this conversation.
            cache_control: { type: 'ephemeral' },
          },
        ],
        tools: this.surface.definitions,
        messages,
        thinking: { type: 'adaptive' },
        output_config: { effort: this.effort },
        // A second breakpoint at the end of the growing history, so each
        // iteration reads back what the previous one wrote.
        cache_control: { type: 'ephemeral' },
      });

      usage.inputTokens += response.usage.input_tokens;
      usage.outputTokens += response.usage.output_tokens;
      usage.cacheReadInputTokens += response.usage.cache_read_input_tokens ?? 0;
      usage.cacheCreationInputTokens += response.usage.cache_creation_input_tokens ?? 0;

      // Append whole, before inspecting anything. Thinking blocks have to go
      // back unmodified for the next request to be valid.
      messages.push({ role: 'assistant', content: response.content });

      // Checked before reading content: on a refusal there may be none.
      if (response.stop_reason === 'refusal') {
        const text = 'I can’t help with that one.';
        this.recordOutbound(text);
        return {
          outcome: 'refusal',
          text,
          messages,
          usage,
          iterations: iteration,
          ...(response.stop_details?.type === 'refusal' && response.stop_details.category
            ? { refusalCategory: response.stop_details.category }
            : {}),
        };
      }

      // A server-side tool hit its iteration limit. Re-send as-is; adding a
      // user message here would be read as a new instruction.
      if (response.stop_reason === 'pause_turn') continue;

      const said = textOf(response.content);

      if (response.stop_reason === 'max_tokens') {
        this.recordOutbound(said);
        return { outcome: 'truncated', text: said, messages, usage, iterations: iteration };
      }

      if (response.stop_reason === 'model_context_window_exceeded') {
        // Nothing useful was produced and retrying the same history cannot
        // help, so stop rather than burning another request on it.
        const text = 'This conversation has got too long for me — let’s start fresh.';
        this.recordOutbound(text);
        return { outcome: 'context_exceeded', text, messages, usage, iterations: iteration };
      }

      const toolUses = response.content.filter(
        (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
      );

      if (response.stop_reason !== 'tool_use' || toolUses.length === 0) {
        this.recordOutbound(said);
        return { outcome: 'reply', text: said, messages, usage, iterations: iteration };
      }

      const results: Anthropic.ToolResultBlockParam[] = [];
      let proposal: ProposedAction | undefined;

      for (const use of toolUses) {
        if (use.name === PROPOSE_TOOL_NAME) {
          const outcome = await this.propose(use.input, input.actorId);
          results.push(toolResult(use.id, outcome.text, outcome.proposal === undefined));
          if (outcome.proposal) proposal = outcome.proposal;
          continue;
        }
        results.push(await this.dispatch(use));
      }

      // Results go back even when we are about to stop: leaving a `tool_use`
      // unanswered makes the stored history invalid for the next turn.
      messages.push({ role: 'user', content: results });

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

  private async dispatch(use: Anthropic.ToolUseBlock): Promise<Anthropic.ToolResultBlockParam> {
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
    return toolResult(use.id, JSON.stringify(result.data ?? result.message), false);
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

  private appendUserTurn(messages: Anthropic.MessageParam[], input: TurnInput): void {
    const context = input.context?.trim();

    if (context && !this.midTurnSystem) {
      // Fallback for models without the system role: same content, but inside
      // the user turn, where it is at least positioned after the cached prefix.
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `<context>\n${context}\n</context>` },
          { type: 'text', text: input.text },
        ],
      });
    } else {
      messages.push({ role: 'user', content: input.text });
      if (context) {
        // Operator channel: it follows a user message and is last in the array,
        // which is where the API requires it — and unlike text in a user turn,
        // nothing a person types can forge it.
        messages.push({ role: 'system', content: context });
      }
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

function toolResult(
  id: string,
  text: string,
  isError: boolean,
): Anthropic.ToolResultBlockParam {
  return {
    type: 'tool_result',
    tool_use_id: id,
    content: [{ type: 'text', text }],
    ...(isError ? { is_error: true } : {}),
  };
}

function textOf(content: readonly Anthropic.ContentBlock[]): string {
  return content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
