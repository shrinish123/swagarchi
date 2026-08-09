import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { SwiggyDomain, ToolInputsByDomain } from './generated/tools.js';
import { normalize, normalizeThrown } from './normalize.js';
import type { SwiggyResult } from './result.js';
import { ClientQuota, DEFAULT_QUOTA, DEFAULT_RETRY, WRITE_TOOLS, withRetry } from './retry.js';
import type { QuotaConfig, RetryPolicy } from './retry.js';

export const SWIGGY_BASE_URL = 'https://mcp.swiggy.com';
const DOMAIN_PATH: Record<SwiggyDomain, string> = { food: '/food', instamart: '/im' };

/**
 * One persistent MCP session per user, across all Swiggy servers.
 *
 * Their rate-limit docs are unusually specific about connection hygiene, and
 * every rule below is one of theirs:
 *
 *   - one session per user, never one per request — auth happens per connection
 *   - initialize domains **sequentially**; connecting to /food and /im at the
 *     same time multiplies auth events and is the top cause of blocks
 *   - stop connecting entirely once blocked, rather than retrying into it
 *
 * The last one is why `blocked` is sticky: after a 429 or a revoked session we
 * refuse to open new connections until the caller explicitly resets.
 */

export interface RateLimitSnapshot {
  limit: number | undefined;
  remaining: number | undefined;
  /** Unix seconds. */
  reset: number | undefined;
  retryAfterSeconds: number | undefined;
  observedAt: number;
}

export interface ToolCallLog {
  tool: string;
  domain: SwiggyDomain;
  durationMs: number;
  status: 'ok' | 'error';
  attempts: number;
  errorCode?: string;
  /** Swiggy traces support tickets by this. Always log it. */
  sessionId: string | undefined;
  reportId?: string | undefined;
}

export interface SessionOptions {
  /** Bearer token from the OAuth flow. */
  accessToken: string;
  baseUrl?: string;
  retry?: Partial<RetryPolicy>;
  quota?: QuotaConfig | false;
  /**
   * Called when a call fails with 401. Swiggy issues no refresh token in v1.0,
   * so re-authentication is interactive and cannot be done for you — this hook
   * lets an application drive it. Returning a new token retries once.
   */
  onAuthRequired?: () => Promise<string | undefined>;
  /** Per-call observability. Log the session id; support traces by it. */
  onToolCall?: (log: ToolCallLog) => void;
}

export class SwiggySession {
  private readonly clients = new Map<SwiggyDomain, Client>();
  private readonly transports = new Map<SwiggyDomain, StreamableHTTPClientTransport>();
  /** Serialises connection attempts — domains must initialise one at a time. */
  private connectChain: Promise<unknown> = Promise.resolve();
  private accessToken: string;
  private readonly baseUrl: string;
  private readonly retry: RetryPolicy;
  private readonly quota: ClientQuota | undefined;
  private readonly options: SessionOptions;

  private lastRateLimit: RateLimitSnapshot | undefined;
  private lastHttpStatus: number | undefined;
  private blockedReason: string | undefined;

  constructor(options: SessionOptions) {
    this.options = options;
    this.accessToken = options.accessToken;
    this.baseUrl = options.baseUrl ?? SWIGGY_BASE_URL;
    this.retry = { ...DEFAULT_RETRY, ...options.retry };
    this.quota =
      options.quota === false ? undefined : new ClientQuota(options.quota ?? DEFAULT_QUOTA);
  }

  /** Most recent `X-RateLimit-*` values seen, per their response contract. */
  get rateLimit(): RateLimitSnapshot | undefined {
    return this.lastRateLimit;
  }

  /** Set once Swiggy blocks us. No new connections are opened until reset. */
  get blocked(): string | undefined {
    return this.blockedReason;
  }

  reset(): void {
    this.blockedReason = undefined;
  }

  setAccessToken(token: string): void {
    this.accessToken = token;
    // Existing transports carry the old token in their headers.
    void this.close();
  }

  /**
   * Connect a domain. Serialised through `connectChain` so two concurrent
   * `call()`s for different domains cannot open two handshakes at once.
   */
  private async clientFor(domain: SwiggyDomain): Promise<Client> {
    const existing = this.clients.get(domain);
    if (existing) return existing;

    const attempt = this.connectChain.then(async () => {
      const cached = this.clients.get(domain);
      if (cached) return cached;
      if (this.blockedReason !== undefined) {
        throw new Error(`Refusing to connect: session is blocked (${this.blockedReason})`);
      }

      const transport = new StreamableHTTPClientTransport(
        new URL(`${this.baseUrl}${DOMAIN_PATH[domain]}`),
        {
          requestInit: { headers: { Authorization: `Bearer ${this.accessToken}` } },
          // The SDK gives no access to response headers, so we wrap fetch to
          // capture X-RateLimit-* and the status. Without this, honouring
          // Retry-After would be impossible.
          fetch: async (input: string | URL | Request, init?: RequestInit) => {
            const response = await fetch(input, init);
            this.captureHeaders(response);
            return response;
          },
        },
      );

      const client = new Client({ name: 'swiggy-kit', version: '0.1.0' });
      await client.connect(transport as unknown as Parameters<Client['connect']>[0]);
      this.clients.set(domain, client);
      this.transports.set(domain, transport);
      return client;
    });

    // Keep the chain alive even if this attempt failed, so one bad connection
    // does not wedge every later one.
    this.connectChain = attempt.catch(() => undefined);
    return attempt;
  }

  private captureHeaders(response: Response): void {
    this.lastHttpStatus = response.status;
    const num = (name: string): number | undefined => {
      const raw = response.headers.get(name);
      if (raw === null) return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const limit = num('X-RateLimit-Limit');
    const remaining = num('X-RateLimit-Remaining');
    const reset = num('X-RateLimit-Reset');
    const retryAfter = num('Retry-After');

    if (limit !== undefined || remaining !== undefined || retryAfter !== undefined) {
      this.lastRateLimit = {
        limit,
        remaining,
        reset,
        retryAfterSeconds: retryAfter,
        observedAt: Date.now(),
      };
    }
    if (response.status === 429 || response.status === 419) {
      this.blockedReason =
        response.status === 429 ? 'rate limited (429)' : 'session revoked (419)';
    }
  }

  /**
   * Call a tool, typed by domain. Applies the client-side quota, retries only
   * genuinely retriable failures, and never retries a write blindly — see
   * `IdempotentOrderPlacer` for the order-placement path, which needs more than
   * retry logic.
   */
  async call<D extends SwiggyDomain, K extends keyof ToolInputsByDomain[D] & string>(
    domain: D,
    tool: K,
    args: ToolInputsByDomain[D][K],
  ): Promise<SwiggyResult<unknown>> {
    const startedAt = Date.now();
    const isWrite = WRITE_TOOLS.has(tool);

    const outcome = await withRetry<SwiggyResult<unknown>>(async () => {
      if (this.quota) {
        const wait = this.quota.delayFor(isWrite);
        if (wait > 0) await this.retry.sleep(wait);
        this.quota.record(isWrite);
      }

      let result: SwiggyResult<unknown>;
      try {
        const client = await this.clientFor(domain);
        const raw = (await client.callTool({
          name: tool,
          arguments: args as Record<string, unknown>,
        })) as CallToolResult;
        result = normalize(raw, { httpStatus: this.lastHttpStatus });
      } catch (err) {
        result = normalizeThrown(err, this.lastHttpStatus);
      }

      if (result.ok) return { value: result, retriable: false };

      // A 401 is not retriable with the same token — but the application may be
      // able to get a new one, in which case exactly one more attempt is fair.
      if (result.error.code === 'UNAUTHENTICATED' || result.error.code === 'TOKEN_EXPIRED') {
        const fresh = await this.options.onAuthRequired?.();
        if (fresh !== undefined && fresh !== this.accessToken) {
          this.setAccessToken(fresh);
          return { value: result, retriable: true, retryAfterSeconds: 0 };
        }
        return { value: result, retriable: false };
      }

      return {
        value: result,
        retriable: result.error.retriable,
        retryAfterSeconds: this.lastRateLimit?.retryAfterSeconds,
      };
    }, this.retry);

    const value = outcome.value;
    this.options.onToolCall?.({
      tool,
      domain,
      durationMs: Date.now() - startedAt,
      status: value.ok ? 'ok' : 'error',
      attempts: outcome.attempts,
      sessionId: this.transports.get(domain)?.sessionId,
      ...(value.ok ? {} : { errorCode: value.error.code, reportId: value.error.reportId }),
    });

    return value;
  }

  async close(): Promise<void> {
    for (const client of this.clients.values()) {
      await client.close().catch(() => undefined);
    }
    this.clients.clear();
    this.transports.clear();
    this.connectChain = Promise.resolve();
  }
}
