import OpenAI from 'openai';
import type { ChatCompletion, ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import { ProviderError } from './types.js';
import type {
  CompletionRequest,
  ModelProvider,
  ProviderMessage,
  ProviderResponse,
  StopReason,
  ToolCall,
  ToolSpec,
} from './types.js';

/**
 * OpenAI Chat Completions, behind the provider port.
 *
 * This adapter is also the Groq adapter. Groq serves the same Chat Completions
 * shape at a different host, so "add Groq" is a base URL and a model name, not
 * a second implementation — see `groqProvider` at the bottom. That is the whole
 * reason the port exists in the shape it does.
 *
 * Three mappings carry the real risk, and each is handled explicitly below
 * rather than left to look obvious:
 *
 *   - **Tool arguments arrive as a JSON string**, not an object. A model that
 *     emits malformed JSON is a normal event, not an exception — the call is
 *     surfaced to the loop with its parse failure as the argument, so the
 *     denylist and the dispatcher still see a tool call and can refuse it. A
 *     throw here would lose the fact that a call was attempted at all.
 *   - **Context exhaustion is an HTTP 400, not a finish reason.** OpenAI
 *     rejects the request outright, so a naive adapter reports "the API is
 *     broken" for what is really "the conversation got too long" — and the
 *     surface then tells the user to try again, which cannot work. It is
 *     translated back into the `context_exceeded` stop reason.
 *   - **Prompt caching is implicit.** There are no breakpoints to place; the
 *     provider caches long stable prefixes on its own. Our job is only to keep
 *     the prefix stable, which the loop already does by putting the system
 *     prompt and tool list first and never mutating them.
 */

export interface OpenAiProviderOptions {
  apiKey: string;
  model: string;
  /** Point at any OpenAI-compatible host. Groq, together.ai, a local runtime. */
  baseUrl?: string | undefined;
  /** Short id for logs and the trajectory. Defaults to `openai`. */
  id?: string | undefined;
  /**
   * Send `reasoning_effort`. Only reasoning models accept it, and a model that
   * does not will reject the request outright — so it is off unless asked for.
   */
  reasoning?: boolean | undefined;
  /**
   * Some OpenAI-compatible hosts still want the deprecated `max_tokens` and
   * reject `max_completion_tokens`. Off by default (the modern field is
   * required by current OpenAI reasoning models).
   */
  legacyMaxTokens?: boolean | undefined;
  client?: OpenAI | undefined;
  timeoutMs?: number | undefined;
}

export class OpenAiProvider implements ModelProvider {
  readonly id: string;
  readonly model: string;
  private readonly client: OpenAI;
  private readonly options: OpenAiProviderOptions;

  constructor(options: OpenAiProviderOptions) {
    this.options = options;
    this.id = options.id ?? 'openai';
    this.model = options.model;
    this.client =
      options.client ??
      new OpenAI({
        apiKey: options.apiKey,
        ...(options.baseUrl !== undefined ? { baseURL: options.baseUrl } : {}),
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
        // One retry, not the SDK's two. A second retry mostly buys another full
        // timeout of silence, and the household is watching a typing indicator
        // the whole time.
        maxRetries: 1,
      });
  }

  async complete(request: CompletionRequest): Promise<ProviderResponse> {
    const messages: ChatCompletionMessageParam[] = [
      { role: 'system', content: request.system },
      ...request.messages.flatMap(toOpenAiMessages),
    ];

    let completion: ChatCompletion;
    try {
      completion = await this.client.chat.completions.create({
        model: this.model,
        messages,
        ...(request.tools.length > 0 ? { tools: request.tools.map(toOpenAiTool) } : {}),
        ...(this.options.legacyMaxTokens
          ? { max_tokens: request.maxTokens }
          : { max_completion_tokens: request.maxTokens }),
        ...(this.options.reasoning ? { reasoning_effort: request.effort } : {}),
      });
    } catch (err) {
      if (isContextLengthError(err)) {
        // Not a failure of the call — a statement about the history. Reported
        // as a stop reason so the loop can compact rather than retry.
        return {
          text: '',
          toolCalls: [],
          stop: 'context_exceeded',
          usage: emptyUsage(),
          raw: null,
        };
      }
      throw new ProviderError(this.id, describe(err), err);
    }

    const choice = completion.choices[0];
    if (!choice) {
      throw new ProviderError(this.id, 'response contained no choices');
    }

    const message = choice.message;
    const toolCalls = (message.tool_calls ?? []).flatMap(toToolCall);

    return {
      text: message.content ?? '',
      toolCalls,
      // `tool_calls` is the documented reason, but a model can also stop with
      // `stop` while still having emitted calls. Trusting the reason alone
      // would silently drop those, so the calls decide.
      stop: mapStop(choice.finish_reason, toolCalls.length > 0),
      usage: {
        inputTokens: completion.usage?.prompt_tokens ?? 0,
        outputTokens: completion.usage?.completion_tokens ?? 0,
        cachedInputTokens: completion.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        // Caching is implicit here — there is no write to account for.
        cacheWriteTokens: 0,
      },
      // The assistant message goes back verbatim next turn: OpenAI matches a
      // tool result to its call by id, and the ids live in here.
      raw: message,
      ...(choice.finish_reason === 'content_filter' ? { refusalCategory: 'content_filter' } : {}),
    };
  }
}

/** Groq speaks Chat Completions, so it is this adapter with a different host. */
export function groqProvider(
  options: Omit<OpenAiProviderOptions, 'baseUrl' | 'id'> & { baseUrl?: string },
): OpenAiProvider {
  return new OpenAiProvider({
    ...options,
    id: 'groq',
    baseUrl: options.baseUrl ?? 'https://api.groq.com/openai/v1',
  });
}

// ─── mapping ────────────────────────────────────────────────────────────────

function toOpenAiTool(tool: ToolSpec): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

function toOpenAiMessages(message: ProviderMessage): ChatCompletionMessageParam[] {
  switch (message.role) {
    case 'user':
      return [{ role: 'user', content: message.text }];

    case 'operator':
      // A system message in place. Unlike text inside a user turn, nothing a
      // person can type reaches this role.
      return [{ role: 'system', content: message.text }];

    case 'assistant':
      // Replayed verbatim — see the note on `raw`. The fallback covers a turn
      // rebuilt from the durable text log after a restart, which has no `raw`.
      if (message.raw && typeof message.raw === 'object') {
        return [message.raw as ChatCompletionMessageParam];
      }
      return [{ role: 'assistant', content: message.text }];

    case 'tool_results':
      // One message per result, each carrying the id of the call it answers.
      // OpenAI rejects the request if a call goes unanswered, which is why the
      // loop returns results even for calls it refused.
      return message.results.map((result) => ({
        role: 'tool' as const,
        tool_call_id: result.callId,
        content: result.text,
      }));
  }
}

function toToolCall(raw: unknown): ToolCall[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const call = raw as {
    id?: unknown;
    type?: unknown;
    function?: { name?: unknown; arguments?: unknown };
  };
  // Custom (non-function) tool types exist and we expose none of them.
  if (call.type !== undefined && call.type !== 'function') return [];
  if (typeof call.id !== 'string' || typeof call.function?.name !== 'string') return [];

  return [
    {
      id: call.id,
      name: call.function.name,
      input: parseArguments(call.function.arguments),
    },
  ];
}

/**
 * Arguments come as a JSON string. Malformed JSON is reported *as* the input
 * rather than thrown: the loop still sees a call to a named tool, so the
 * denylist runs and the model gets a readable error back. Throwing would erase
 * the attempt, and an attempt on a forbidden tool is exactly the thing the
 * trajectory needs to record.
 */
function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { __malformed_arguments: raw };
  }
}

function mapStop(reason: ChatCompletion.Choice['finish_reason'], hasToolCalls: boolean): StopReason {
  if (hasToolCalls) return 'tools';
  switch (reason) {
    case 'tool_calls':
    case 'function_call':
      return 'tools';
    case 'length':
      return 'truncated';
    case 'content_filter':
      return 'refusal';
    case 'stop':
    default:
      return 'end';
  }
}

/**
 * OpenAI reports an over-long conversation as a 400 with `context_length_exceeded`.
 * Matched on the code where present and the message otherwise, because
 * compatible hosts word it differently.
 */
function isContextLengthError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { status?: unknown; code?: unknown; message?: unknown };
  if (candidate.code === 'context_length_exceeded') return true;
  if (candidate.status !== 400) return false;
  const message = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  return (
    message.includes('context length') ||
    message.includes('context_length') ||
    message.includes('maximum context') ||
    message.includes('too many tokens')
  );
}

function describe(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const candidate = err as { status?: unknown; message?: unknown };
    const status = typeof candidate.status === 'number' ? `${candidate.status}: ` : '';
    if (typeof candidate.message === 'string') return `${status}${candidate.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function emptyUsage() {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };
}
