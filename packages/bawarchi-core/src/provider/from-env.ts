import { AnthropicProvider } from './anthropic.js';
import { OpenAiProvider, groqProvider } from './openai.js';
import type { ModelProvider } from './types.js';

/**
 * Which model answers, chosen once at startup from the environment.
 *
 * `BAWARCHI_PROVIDER` picks the adapter; each one reads its own key and model.
 * The point of routing it through here rather than in `serve.ts` is that the
 * composition root should read as one line — a provider is a dependency like
 * the database, not a branch in the middle of the wiring.
 *
 * Groq is not a separate adapter: it speaks OpenAI's Chat Completions shape, so
 * it is `OpenAiProvider` pointed at a different host. That is the whole reason
 * the port is shaped around Chat Completions rather than something more
 * abstract — the second provider cost a base URL.
 */

export type ProviderName = 'openai' | 'groq' | 'anthropic';

const DEFAULTS: Record<ProviderName, string> = {
  openai: 'o4-mini',
  groq: 'llama-3.3-70b-versatile',
  anthropic: 'claude-opus-5',
};

/**
 * Models that accept `reasoning_effort`. Sending it to one that does not is a
 * hard rejection, not a no-op, so this is an allowlist rather than a guess.
 * Override with `OPENAI_REASONING=on|off` when running something not listed.
 */
const REASONING_PREFIXES = ['gpt-5', 'o1', 'o3', 'o4'];

export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const name = (env['BAWARCHI_PROVIDER'] ?? 'openai').toLowerCase() as ProviderName;

  const need = (key: string): string => {
    const value = env[key];
    if (!value) {
      throw new Error(`${key} must be set for BAWARCHI_PROVIDER=${name}. See .env.example.`);
    }
    return value;
  };

  /**
   * How long one model call may take.
   *
   * The SDK's own default is ten minutes with retries on top, and nothing here
   * ever overrode it — so a slow call held a turn open for a very long time
   * while the household saw nothing at all. Measured: a turn began at 01:02,
   * made its last tool call at 01:07, and never spoke again.
   *
   * Ninety seconds is generous for a reply and short enough that a stuck call
   * becomes an error the router can actually report. One retry, not two: a
   * second retry mostly buys another ninety seconds of silence.
   */
  const timeoutMs = Number(env['MODEL_TIMEOUT_MS'] ?? 90_000);

  switch (name) {
    case 'openai': {
      const model = env['OPENAI_MODEL'] ?? DEFAULTS.openai;
      return new OpenAiProvider({
        apiKey: need('OPENAI_API_KEY'),
        model,
        timeoutMs,
        ...(env['OPENAI_BASE_URL'] ? { baseUrl: env['OPENAI_BASE_URL'] } : {}),
        reasoning: readReasoning(env, model),
      });
    }

    case 'groq': {
      const model = env['GROQ_MODEL'] ?? DEFAULTS.groq;
      return groqProvider({
        apiKey: need('GROQ_API_KEY'),
        model,
        timeoutMs,
        ...(env['GROQ_BASE_URL'] ? { baseUrl: env['GROQ_BASE_URL'] } : {}),
        // Groq serves open models that take the deprecated `max_tokens` and
        // reject `max_completion_tokens`.
        legacyMaxTokens: env['GROQ_LEGACY_MAX_TOKENS'] !== 'off',
      });
    }

    case 'anthropic':
      return new AnthropicProvider({
        apiKey: need('ANTHROPIC_API_KEY'),
        model: env['ANTHROPIC_MODEL'] ?? DEFAULTS.anthropic,
      });

    default:
      throw new Error(
        `Unknown BAWARCHI_PROVIDER "${String(name)}". Expected openai, groq, or anthropic.`,
      );
  }
}

function readReasoning(env: NodeJS.ProcessEnv, model: string): boolean {
  const override = env['OPENAI_REASONING'];
  if (override === 'on') return true;
  if (override === 'off') return false;
  return REASONING_PREFIXES.some((prefix) => model.startsWith(prefix));
}
