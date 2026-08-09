import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MockDomain, MockSwiggy } from '../index.js';
import { RateLimitError, UpstreamError } from '../servers/shared.js';
import { DEFAULT_RATE_LIMITS, RateLimiter, WRITE_TOOLS } from './ratelimit.js';
import type { RateLimitConfig } from './ratelimit.js';

export interface MockServerOptions {
  mock: MockSwiggy;
  /** 0 picks a free port — use `handle.url` to find out which. */
  port?: number;
  host?: string;
  rateLimits?: RateLimitConfig | false;
}

export interface MockServerHandle {
  url: string;
  port: number;
  /** Endpoint for a given domain, e.g. `http://127.0.0.1:5173/food`. */
  endpoint(domain: MockDomain): string;
  close(): Promise<void>;
}

/** Path → domain, matching Swiggy's real routing (`/food`, `/im`). */
const PATH_TO_DOMAIN: Record<string, MockDomain> = {
  '/food': 'food',
  '/im': 'instamart',
  '/instamart': 'instamart',
};

/**
 * Hosts the mock over streamable HTTP on the same paths Swiggy uses, so a
 * client can be pointed at it by changing one base URL.
 *
 * Rate limiting and the fault layer live here rather than inside the MCP server
 * because both are HTTP-level concerns: a 429 with Retry-After, or a 503 on a
 * request whose side effect already committed, cannot be expressed as a
 * tool result.
 */
export async function startMockServer(options: MockServerOptions): Promise<MockServerHandle> {
  const { mock } = options;
  const host = options.host ?? '127.0.0.1';
  const limiter =
    options.rateLimits === false
      ? undefined
      : new RateLimiter(options.rateLimits ?? DEFAULT_RATE_LIMITS);

  // One transport per domain, held open for the process lifetime — the same
  // "one persistent session per user" hygiene the rate-limit docs demand.
  const transports = new Map<MockDomain, StreamableHTTPServerTransport>();

  for (const domain of ['food', 'instamart'] as const) {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });
    // The SDK's transport class types `onclose` as `(() => void) | undefined`
    // while the `Transport` interface it implements declares `onclose?: () => void`.
    // Under exactOptionalPropertyTypes those are incompatible — an SDK typing
    // gap, not a real mismatch. Narrowed here rather than relaxing the flag.
    await mock.server(domain).connect(transport as unknown as Parameters<McpServer['connect']>[0]);
    transports.set(domain, transport);
  }

  const httpServer: Server = createServer((req, res) => {
    void handleRequest(req, res, { mock, transports, limiter });
  });

  const port = await new Promise<number>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(options.port ?? 0, host, () => {
      const address = httpServer.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Failed to determine bound port'));
        return;
      }
      resolve(address.port);
    });
  });

  const url = `http://${host}:${port}`;
  return {
    url,
    port,
    endpoint: (domain) => `${url}${domain === 'food' ? '/food' : '/im'}`,
    close: async () => {
      for (const transport of transports.values()) await transport.close();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

interface HandlerDeps {
  mock: MockSwiggy;
  transports: Map<MockDomain, StreamableHTTPServerTransport>;
  limiter: RateLimiter | undefined;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HandlerDeps,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  // Control plane — lets a test or another process drive fault injection
  // without an in-process handle on the mock.
  if (path === '/_mock/scenario' && req.method === 'POST') {
    await handleScenarioControl(req, res, deps.mock);
    return;
  }
  if (path === '/_mock/state' && req.method === 'GET') {
    sendJson(res, 200, {
      activeScenario: deps.mock.activeScenario ?? null,
      armedFaults: deps.mock.faults.armed.length,
      foodCartLines: deps.mock.world.foodCart.lines.length,
      instamartCartLines: deps.mock.world.instamartCart.lines.length,
    });
    return;
  }

  const domain = PATH_TO_DOMAIN[path];
  if (!domain) {
    sendJson(res, 404, { success: false, error: { message: `Unknown endpoint ${path}` } });
    return;
  }

  const transport = deps.transports.get(domain);
  if (!transport) {
    sendJson(res, 503, {
      success: false,
      error: { message: `Domain ${domain} is not enabled on this mock` },
    });
    return;
  }

  const body = await readBody(req);

  if (deps.limiter && req.method === 'POST') {
    // Keyed on user+server, as Swiggy scopes it. The mock has one user, so the
    // token stands in for the identity.
    const authHeader = req.headers.authorization ?? 'anonymous';
    const toolName = extractToolName(body);
    const verdict = deps.limiter.check(
      `${authHeader}:${domain}`,
      toolName !== undefined && WRITE_TOOLS.has(toolName),
      Date.now(),
    );

    res.setHeader('X-RateLimit-Limit', String(verdict.limit));
    res.setHeader('X-RateLimit-Remaining', String(verdict.remaining));
    res.setHeader('X-RateLimit-Reset', String(verdict.reset));

    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      sendJson(res, 429, {
        success: false,
        error: { message: 'Too many requests. Please retry after some time.' },
      });
      return;
    }
  }

  try {
    await transport.handleRequest(req, res, body);
  } catch (err) {
    // Fault-injected transport failures arrive here and must surface as the
    // HTTP status a real client would branch on, not as a generic 500.
    if (res.headersSent) return;
    if (err instanceof RateLimitError) {
      res.setHeader('Retry-After', String(err.retryAfterSeconds));
      sendJson(res, 429, { success: false, error: { message: err.message } });
      return;
    }
    if (err instanceof UpstreamError) {
      sendJson(res, err.status, { success: false, error: { message: err.message } });
      return;
    }
    sendJson(res, 500, {
      success: false,
      error: { message: err instanceof Error ? err.message : 'Internal error' },
    });
  }
}

async function handleScenarioControl(
  req: IncomingMessage,
  res: ServerResponse,
  mock: MockSwiggy,
): Promise<void> {
  const body = (await readBody(req)) as { scenario?: string; clear?: boolean } | undefined;
  try {
    if (body?.clear === true) {
      mock.clearFaults();
      sendJson(res, 200, { ok: true, activeScenario: null });
      return;
    }
    if (typeof body?.scenario !== 'string') {
      sendJson(res, 400, { ok: false, error: 'Body must be {"scenario": "<name>"} or {"clear": true}' });
      return;
    }
    mock.scenario(body.scenario);
    sendJson(res, 200, { ok: true, activeScenario: body.scenario });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

function extractToolName(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const rpc = body as { method?: unknown; params?: { name?: unknown } };
  if (rpc.method !== 'tools/call') return undefined;
  return typeof rpc.params?.name === 'string' ? rpc.params.name : undefined;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  if (req.method !== 'POST') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}
