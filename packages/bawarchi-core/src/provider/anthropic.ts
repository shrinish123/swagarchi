import Anthropic from '@anthropic-ai/sdk';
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
 * Anthropic, behind the provider port.
 *
 * Not on the default path any more — `serve.ts` wires OpenAI. It stays because
 * it costs almost nothing now that the port exists, and because it is the
 * implementation the agent loop was originally proven against: keeping it
 * runnable is what makes "did the loop break, or did the provider?" a question
 * you can answer by swapping one line.
 *
 * Two things it does that the OpenAI adapter does not, both of which the port
 * deliberately hides from the loop:
 *
 *   - **Thinking blocks are echoed back untouched.** The API rejects a
 *     conversation whose thinking blocks were edited or dropped, so the whole
 *     content array is stored as the turn's `raw` and replayed verbatim.
 *   - **Cache breakpoints are explicit.** Tools render first and never change,
 *     so one marker on the last tool keeps the catalogue warm across every
 *     household; a second at the end of the growing history means each
 *     iteration reads back what the last one wrote.
 */

/** Models that accept a mid-conversation `role: "system"` message. */
const MID_TURN_SYSTEM_MODELS = ['claude-opus-5', 'claude-opus-4-8', 'claude-fable-5'];

export interface AnthropicProviderOptions {
  apiKey: string;
  model: string;
  client?: Anthropic | undefined;
  /**
   * Override the mid-conversation-system-message decision. Defaults to whether
   * the model is known to support it; when false, operator context is folded
   * into the user turn instead.
   */
  midTurnSystemMessages?: boolean | undefined;
}

export class AnthropicProvider implements ModelProvider {
  readonly id = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;
  private readonly midTurnSystem: boolean;

  constructor(options: AnthropicProviderOptions) {
    this.model = options.model;
    this.client = options.client ?? new Anthropic({ apiKey: options.apiKey });
    this.midTurnSystem =
      options.midTurnSystemMessages ??
      MID_TURN_SYSTEM_MODELS.some((known) => options.model.startsWith(known));
  }

  async complete(request: CompletionRequest): Promise<ProviderResponse> {
    const tools = request.tools.map(toAnthropicTool);
    // Tools render first and are identical across households, so one
    // breakpoint here caches the catalogue for everyone.
    const last = tools[tools.length - 1];
    if (last) last.cache_control = { type: 'ephemeral' };

    let response: Anthropic.Message;
    try {
      response = await this.client.messages.create({
        model: this.model,
        max_tokens: request.maxTokens,
        system: [
          { type: 'text', text: request.system, cache_control: { type: 'ephemeral' } },
        ],
        ...(tools.length > 0 ? { tools } : {}),
        messages: this.toAnthropicMessages(request.messages),
        thinking: { type: 'adaptive' },
        output_config: { effort: request.effort },
        cache_control: { type: 'ephemeral' },
      });
    } catch (err) {
      throw new ProviderError(this.id, err instanceof Error ? err.message : String(err), err);
    }

    const toolCalls: ToolCall[] = response.content
      .filter((block): block is Anthropic.ToolUseBlock => block.type === 'tool_use')
      .map((block) => ({ id: block.id, name: block.name, input: block.input }));

    return {
      text: textOf(response.content),
      toolCalls,
      stop: mapStop(response.stop_reason, toolCalls.length > 0),
      usage: {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cachedInputTokens: response.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
      },
      // The whole content array, thinking blocks included. Replayed unchanged.
      raw: response.content,
      ...(response.stop_details?.type === 'refusal' && response.stop_details.category
        ? { refusalCategory: response.stop_details.category }
        : {}),
    };
  }

  private toAnthropicMessages(
    messages: readonly ProviderMessage[],
  ): Anthropic.MessageParam[] {
    const out: Anthropic.MessageParam[] = [];

    for (const message of messages) {
      switch (message.role) {
        case 'user':
          out.push({ role: 'user', content: message.text });
          break;

        case 'operator': {
          if (this.midTurnSystem) {
            out.push({ role: 'system', content: message.text });
            break;
          }
          // No system role on this model: fold into the preceding user turn,
          // where it at least sits after the cached prefix.
          const previous = out[out.length - 1];
          if (previous?.role === 'user' && typeof previous.content === 'string') {
            previous.content = `<context>\n${message.text}\n</context>\n\n${previous.content}`;
          } else {
            out.push({ role: 'user', content: `<context>\n${message.text}\n</context>` });
          }
          break;
        }

        case 'assistant':
          out.push({
            role: 'assistant',
            content: Array.isArray(message.raw)
              ? (message.raw as Anthropic.ContentBlockParam[])
              : message.text,
          });
          break;

        case 'tool_results':
          out.push({
            role: 'user',
            content: message.results.map((result) => ({
              type: 'tool_result' as const,
              tool_use_id: result.callId,
              content: [{ type: 'text' as const, text: result.text }],
              ...(result.isError ? { is_error: true } : {}),
            })),
          });
          break;
      }
    }

    return out;
  }
}

function toAnthropicTool(tool: ToolSpec): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
  };
}

function mapStop(reason: Anthropic.Message['stop_reason'], hasToolCalls: boolean): StopReason {
  if (reason === 'refusal') return 'refusal';
  if (reason === 'model_context_window_exceeded') return 'context_exceeded';
  if (reason === 'max_tokens') return 'truncated';
  if (reason === 'pause_turn') return 'pause';
  if (hasToolCalls || reason === 'tool_use') return 'tools';
  return 'end';
}

function textOf(content: readonly Anthropic.ContentBlock[]): string {
  return content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim();
}
