import { describe, expect, it, vi } from 'vitest';
import type OpenAI from 'openai';
import { OpenAiProvider, groqProvider } from '../src/provider/openai.js';
import { providerFromEnv } from '../src/provider/from-env.js';
import { ProviderError } from '../src/provider/types.js';
import type { CompletionRequest, ToolSpec } from '../src/provider/types.js';

/**
 * The adapter's mapping, which is where switching providers can go quietly
 * wrong. The loop's own behaviour is covered in `agent.test.ts` against a
 * scripted provider; what is tested here is strictly translation — the places
 * where OpenAI's wire shape and the port disagree.
 */

const TOOL: ToolSpec = {
  name: 'food__get_food_cart',
  description: 'Read the cart',
  inputSchema: { type: 'object', properties: { addressId: { type: 'string' } } },
};

function request(partial: Partial<CompletionRequest> = {}): CompletionRequest {
  return {
    system: 'You are Bawarchi.',
    tools: [TOOL],
    messages: [{ role: 'user', text: 'what is in my cart' }],
    maxTokens: 1000,
    effort: 'medium',
    ...partial,
  };
}

/** A canned Chat Completion, plus the params the adapter actually sent. */
function scriptOpenAi(completion: unknown) {
  const create = vi.fn(() => Promise.resolve(completion));
  const client = { chat: { completions: { create } } } as unknown as OpenAI;
  const sent = (): Record<string, unknown> => {
    const call = create.mock.calls[0] as unknown[] | undefined;
    if (!call) throw new Error('the adapter never called the client');
    return call[0] as Record<string, unknown>;
  };
  return { client, create, sent };
}

function completion(
  message: Record<string, unknown>,
  finish: string,
  usage?: Record<string, unknown>,
) {
  return {
    choices: [{ message, finish_reason: finish, index: 0 }],
    usage: usage ?? {
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 60 },
    },
  };
}

function provider(client: OpenAI, extra: Record<string, unknown> = {}) {
  return new OpenAiProvider({ apiKey: 'k', model: 'o4-mini', client, ...extra });
}

// ─── tools and messages out ─────────────────────────────────────────────────

describe('request mapping', () => {
  it('wraps neutral tool specs in the function envelope', async () => {
    const script = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(script.client).complete(request());

    const tools = script.sent()['tools'] as Array<Record<string, never>>;
    expect(tools[0]).toEqual({
      type: 'function',
      function: {
        name: 'food__get_food_cart',
        description: 'Read the cart',
        // `parameters`, not `input_schema` — the rename that silently produces
        // a schema-less tool if it is missed.
        parameters: TOOL.inputSchema,
      },
    });
  });

  it('puts the system prompt first, where a long stable prefix caches', async () => {
    const script = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(script.client).complete(request());

    const messages = script.sent()['messages'] as Array<{ role: string; content: string }>;
    expect(messages[0]).toEqual({ role: 'system', content: 'You are Bawarchi.' });
  });

  it('sends operator context as its own system message, in place', async () => {
    const script = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(script.client).complete(
      request({
        messages: [
          { role: 'user', text: 'anything nearby' },
          { role: 'operator', text: 'Local time: 19:40' },
        ],
      }),
    );

    const messages = script.sent()['messages'] as Array<{ role: string; content: string }>;
    expect(messages[messages.length - 1]).toEqual({ role: 'system', content: 'Local time: 19:40' });
  });

  it('replays the assistant turn verbatim so tool-call ids survive', async () => {
    const script = scriptOpenAi(completion({ content: 'done' }, 'stop'));
    const raw = { role: 'assistant', content: null, tool_calls: [{ id: 'call_1' }] };
    await provider(script.client).complete(
      request({
        messages: [
          { role: 'user', text: 'cart?' },
          { role: 'assistant', text: '', toolCalls: [], raw },
          { role: 'tool_results', results: [{ callId: 'call_1', text: '{}', isError: false }] },
        ],
      }),
    );

    const messages = script.sent()['messages'] as Array<Record<string, unknown>>;
    expect(messages[2]).toBe(raw);
    // One `tool` message per result, carrying the id of the call it answers.
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{}' });
  });

  it('falls back to plain text for a turn rebuilt after a restart', async () => {
    const script = scriptOpenAi(completion({ content: 'ok' }, 'stop'));
    await provider(script.client).complete(
      request({
        messages: [
          { role: 'user', text: 'hi' },
          // No `raw` — this came back from the durable text log.
          { role: 'assistant', text: 'Hello.', toolCalls: [], raw: null },
        ],
      }),
    );

    const messages = script.sent()['messages'] as Array<Record<string, unknown>>;
    expect(messages[2]).toEqual({ role: 'assistant', content: 'Hello.' });
  });

  it('only sends reasoning_effort when the model takes it', async () => {
    const off = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(off.client).complete(request());
    expect(off.sent()['reasoning_effort']).toBeUndefined();

    const on = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(on.client, { reasoning: true }).complete(request({ effort: 'high' }));
    expect(on.sent()['reasoning_effort']).toBe('high');
  });

  it('uses the modern output cap, or the legacy one where a host demands it', async () => {
    const modern = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(modern.client).complete(request());
    expect(modern.sent()['max_completion_tokens']).toBe(1000);
    expect(modern.sent()['max_tokens']).toBeUndefined();

    const legacy = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await provider(legacy.client, { legacyMaxTokens: true }).complete(request());
    expect(legacy.sent()['max_tokens']).toBe(1000);
    expect(legacy.sent()['max_completion_tokens']).toBeUndefined();
  });
});

// ─── responses in ───────────────────────────────────────────────────────────

describe('response mapping', () => {
  it('parses tool-call arguments out of their JSON string', async () => {
    const script = scriptOpenAi(
      completion(
        {
          content: null,
          tool_calls: [
            {
              id: 'call_9',
              type: 'function',
              function: { name: 'food__get_food_cart', arguments: '{"addressId":"addr_1"}' },
            },
          ],
        },
        'tool_calls',
      ),
    );

    const result = await provider(script.client).complete(request());

    expect(result.stop).toBe('tools');
    expect(result.toolCalls[0]).toEqual({
      id: 'call_9',
      name: 'food__get_food_cart',
      input: { addressId: 'addr_1' },
    });
  });

  it('surfaces malformed arguments as a call rather than throwing', async () => {
    // A throw would erase the fact that a call was attempted — and an attempt
    // on a forbidden tool is exactly what the trajectory needs to record.
    const script = scriptOpenAi(
      completion(
        {
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'food__place_food_order', arguments: '{oops' } },
          ],
        },
        'tool_calls',
      ),
    );

    const result = await provider(script.client).complete(request());

    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]!.name).toBe('food__place_food_order');
    expect(result.toolCalls[0]!.input).toEqual({ __malformed_arguments: '{oops' });
  });

  it('treats empty arguments as an empty object', async () => {
    const script = scriptOpenAi(
      completion(
        { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '' } }] },
        'tool_calls',
      ),
    );
    const result = await provider(script.client).complete(request());
    expect(result.toolCalls[0]!.input).toEqual({});
  });

  it('reports tools when calls are present even if the reason says stop', async () => {
    const script = scriptOpenAi(
      completion(
        { content: 'here', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
        'stop',
      ),
    );
    const result = await provider(script.client).complete(request());
    expect(result.stop).toBe('tools');
  });

  it('maps the finish reasons the loop branches on', async () => {
    const cases: Array<[string, string]> = [
      ['stop', 'end'],
      ['length', 'truncated'],
      ['tool_calls', 'tools'],
      ['content_filter', 'refusal'],
    ];
    for (const [finish, expected] of cases) {
      const script = scriptOpenAi(completion({ content: 'x' }, finish));
      const result = await provider(script.client).complete(request());
      expect(result.stop, finish).toBe(expected);
    }
  });

  it('carries usage across, cached tokens included', async () => {
    const script = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    const result = await provider(script.client).complete(request());
    expect(result.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 60,
      // Caching is implicit here — there is no write to account for.
      cacheWriteTokens: 0,
    });
  });

  it('turns an over-long conversation into a stop reason, not an error', async () => {
    // OpenAI rejects this outright with a 400. Reported as a failure it reads
    // as "the API is broken", and the surface tells the user to try again —
    // which cannot work, because the history is what is too long.
    const err = Object.assign(new Error('This model\'s maximum context length is 128000 tokens'), {
      status: 400,
      code: 'context_length_exceeded',
    });
    const create = vi.fn(() => Promise.reject(err));
    const client = { chat: { completions: { create } } } as unknown as OpenAI;

    const result = await provider(client).complete(request());

    expect(result.stop).toBe('context_exceeded');
    expect(result.toolCalls).toHaveLength(0);
  });

  it('wraps any other failure as a ProviderError naming the provider', async () => {
    const err = Object.assign(new Error('invalid api key'), { status: 401 });
    const create = vi.fn(() => Promise.reject(err));
    const client = { chat: { completions: { create } } } as unknown as OpenAI;

    await expect(provider(client).complete(request())).rejects.toBeInstanceOf(ProviderError);
    await expect(provider(client).complete(request())).rejects.toThrow(/openai.*401.*invalid api key/);
  });

  it('refuses a response with no choices rather than reading undefined', async () => {
    const script = scriptOpenAi({ choices: [], usage: {} });
    await expect(provider(script.client).complete(request())).rejects.toThrow(/no choices/);
  });
});

// ─── Groq is the same adapter ───────────────────────────────────────────────

describe('groq', () => {
  it('is the OpenAI adapter at a different host', () => {
    const groq = groqProvider({ apiKey: 'k', model: 'llama-3.3-70b-versatile' });
    expect(groq).toBeInstanceOf(OpenAiProvider);
    expect(groq.id).toBe('groq');
    expect(groq.model).toBe('llama-3.3-70b-versatile');
  });
});

describe('providerFromEnv', () => {
  it('defaults to OpenAI on a reasoning model', () => {
    const p = providerFromEnv({ OPENAI_API_KEY: 'k' });
    expect(p.id).toBe('openai');
    expect(p.model).toBe('o4-mini');
  });

  it('picks the reasoning flag from the model, both ways', async () => {
    // The allowlist is load-bearing: a model that does not take the parameter
    // rejects the whole request rather than ignoring the field, so getting
    // this wrong breaks every call rather than degrading quietly.
    //
    // Driven through an injected client — `providerFromEnv` builds a real one,
    // and a test that reaches the network is not a test.
    const reasoning = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await new OpenAiProvider({
      apiKey: 'k',
      model: 'o4-mini',
      client: reasoning.client,
      reasoning: true,
    }).complete(request({ effort: 'medium' }));
    expect(reasoning.sent()['reasoning_effort']).toBe('medium');

    const chat = scriptOpenAi(completion({ content: 'hi' }, 'stop'));
    await new OpenAiProvider({
      apiKey: 'k',
      model: 'gpt-4o-mini',
      client: chat.client,
      reasoning: false,
    }).complete(request());
    expect(chat.sent()['reasoning_effort']).toBeUndefined();
  });

  it('selects Groq and its default model', () => {
    const p = providerFromEnv({ BAWARCHI_PROVIDER: 'groq', GROQ_API_KEY: 'k' });
    expect(p.id).toBe('groq');
  });

  it('still reaches Anthropic when asked', () => {
    const p = providerFromEnv({
      BAWARCHI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'k',
    });
    expect(p.id).toBe('anthropic');
  });

  it('names the missing key rather than failing at the first request', () => {
    expect(() => providerFromEnv({ BAWARCHI_PROVIDER: 'groq' })).toThrow(
      /GROQ_API_KEY/,
    );
  });

  it('rejects an unknown provider by name', () => {
    expect(() =>
      providerFromEnv({ BAWARCHI_PROVIDER: 'llamafile' }),
    ).toThrow(/Unknown BAWARCHI_PROVIDER/);
  });
});
