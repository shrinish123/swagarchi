/**
 * The model provider port.
 *
 * The agent loop is where this product's safety properties live — the denylist
 * is consulted at dispatch, `propose_order` ends the turn, every call lands in
 * the trajectory. None of that is about a vendor, but until now all of it was
 * written against one vendor's JSON, which meant switching models meant
 * rewriting the loop that enforces the rules.
 *
 * So the loop talks to this interface instead. Providers differ in ways that
 * genuinely matter — Anthropic wants thinking blocks echoed back untouched,
 * OpenAI wants `tool_calls` on the assistant message and a `tool` message per
 * result — and the port handles that with one deliberate escape hatch: every
 * assistant turn carries an opaque `raw` payload that the loop stores and hands
 * back without ever looking inside. The loop keeps what it needs (text, tool
 * calls, why we stopped); the provider keeps what only it understands.
 *
 * What is deliberately *not* here: prompt-cache breakpoints. Anthropic wants
 * explicit `cache_control` markers, OpenAI caches long prefixes on its own, and
 * a lowest-common-denominator abstraction over the two would be a wrong model
 * of both. Each adapter does its own caching.
 */

/** A tool as the model sees it. JSON Schema, no vendor wrapper. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  /** Provider-assigned id. Echoed on the matching result. */
  id: string;
  name: string;
  /** Already parsed. Adapters that receive a JSON string parse it. */
  input: unknown;
}

export interface ToolResult {
  callId: string;
  text: string;
  isError: boolean;
}

export type ProviderMessage =
  | { role: 'user'; text: string }
  /**
   * Per-turn operator context — local time, the household's address.
   *
   * A separate role rather than text inside the user turn, because nothing a
   * person types should be able to forge it. Adapters map it to whatever their
   * provider offers (Anthropic: a mid-conversation `system` message; OpenAI: a
   * `system` message in place), and fall back to folding it into the user turn
   * where the provider has nothing equivalent.
   */
  | { role: 'operator'; text: string }
  | {
      role: 'assistant';
      text: string;
      toolCalls: ToolCall[];
      /**
       * The provider's own representation of this turn, stored verbatim and
       * replayed on the next request. This is where Anthropic's thinking
       * blocks and OpenAI's `tool_calls` live. The loop never inspects it.
       */
      raw: unknown;
    }
  | { role: 'tool_results'; results: ToolResult[] };

/**
 * Why generation stopped, normalised.
 *
 * Each of these leads somewhere different in the loop, which is why they are
 * separate rather than an `ok`/`error` split: `truncated` means raise the
 * output cap, `context_exceeded` means the history is too long and raising the
 * cap would not help, and `refusal` means nothing usable was produced at all.
 */
export type StopReason =
  /** Finished normally. */
  | 'end'
  /** Wants tools run. `toolCalls` is non-empty. */
  | 'tools'
  /** Hit the output cap mid-answer. */
  | 'truncated'
  /** The conversation no longer fits. Compact or drop history. */
  | 'context_exceeded'
  /** Declined by the provider's safety layer. `text` may be empty. */
  | 'refusal'
  /** A provider-side tool loop paused. Re-send as-is; add no new instruction. */
  | 'pause';

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens served from the provider's prompt cache, when it reports them. */
  cachedInputTokens: number;
  /** Tokens written to cache. Providers with implicit caching report zero. */
  cacheWriteTokens: number;
}

export interface ProviderResponse {
  text: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  usage: ProviderUsage;
  /** Stored on the assistant turn and replayed. See `ProviderMessage`. */
  raw: unknown;
  /** Set on a refusal when the provider names a category. */
  refusalCategory?: string | undefined;
}

export interface CompletionRequest {
  system: string;
  tools: readonly ToolSpec[];
  messages: readonly ProviderMessage[];
  maxTokens: number;
  /**
   * How hard to think. Mapped per provider — reasoning effort on models that
   * have it, ignored on models that don't. Not a token budget.
   */
  effort: 'low' | 'medium' | 'high';
}

export interface ModelProvider {
  /** Short name for logs and the trajectory, e.g. `openai`, `groq`. */
  readonly id: string;
  /** The model actually being called. Logged so a run is reproducible. */
  readonly model: string;
  complete(request: CompletionRequest): Promise<ProviderResponse>;
}

/**
 * Raised when a provider fails in a way the loop cannot act on.
 *
 * Distinct from a `refusal`, which is a normal outcome the loop reports to the
 * user. This is transport, auth, or a malformed response — the surface catches
 * it and says something went wrong.
 */
export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    override readonly cause?: unknown,
  ) {
    super(`${provider}: ${message}`);
    this.name = 'ProviderError';
  }
}
