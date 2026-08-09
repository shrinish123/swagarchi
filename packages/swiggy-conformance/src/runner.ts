import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import { SWIGGY_BASE } from './oauth.js';
import type { StoredToken } from './oauth.js';
import { PROBES, assertProbesSafe } from './probes.js';
import type { Domain, Probe, ProbeContext } from './probes.js';
import { assertListsDisjoint, assertReadOnly } from './safety.js';
import { diffShapes, shapeOf } from './shape.js';
import type { Finding, Shape } from './shape.js';

/** Polite spacing between live calls — well inside the 70/min quota. */
const CALL_SPACING_MS = 400;

const DOMAIN_PATH: Record<Domain, string> = { food: '/food', instamart: '/im' };

export interface ProbeOutcome {
  probe: string;
  tool: string;
  domain: Domain;
  status: 'compared' | 'skipped' | 'live-error' | 'transport-error';
  detail?: string;
  /** Verbatim `error.message` from live — the only string value we retain. */
  liveErrorMessage?: string;
  mockErrorMessage?: string;
  liveShape?: Shape;
  mockShape?: Shape;
  findings: Finding[];
  /** Envelope-level facts worth reporting on their own. */
  liveSuccess?: boolean;
  mockSuccess?: boolean;
}

export interface ConformanceReport {
  ranAt: string;
  tokenScope: string;
  toolListDiff: {
    domain: Domain;
    liveOnly: string[];
    mockOnly: string[];
    shared: number;
  }[];
  outcomes: ProbeOutcome[];
}

// ─── clients ────────────────────────────────────────────────────────────────

interface Callable {
  listTools: () => Promise<string[]>;
  call: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  close: () => Promise<void>;
}

/**
 * The SDK's transport classes type `sessionId` / `onclose` as `T | undefined`
 * while the `Transport` interface declares them optional. Incompatible under
 * exactOptionalPropertyTypes — an SDK typing gap, narrowed here.
 */
function asTransport(t: unknown): Parameters<Client['connect']>[0] {
  return t as Parameters<Client['connect']>[0];
}

async function liveClient(domain: Domain, token: StoredToken): Promise<Callable> {
  const url = new URL(`${SWIGGY_BASE}${DOMAIN_PATH[domain]}`);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { Authorization: `${token.tokenType} ${token.accessToken}` },
    },
  });
  const client = new Client({ name: 'bawarchi-conformance', version: '0.1.0' });
  await client.connect(asTransport(transport));

  return {
    listTools: async () => (await client.listTools()).tools.map((t) => t.name),
    call: async (tool, args) => {
      // The safety gate. Every live call passes through here.
      assertReadOnly(tool);
      return (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    },
    close: () => client.close(),
  };
}

async function mockClient(domain: Domain): Promise<Callable> {
  const mock = createMock({ seed: 'conformance' });
  const server = mock.server(domain);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'conformance-mock', version: '0.1.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  return {
    listTools: async () => (await client.listTools()).tools.map((t) => t.name),
    call: async (tool, args) =>
      (await client.callTool({ name: tool, arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

// ─── envelope handling ──────────────────────────────────────────────────────

interface ParsedEnvelope {
  success: boolean;
  data: unknown;
  errorMessage: string | undefined;
}

function parseEnvelope(result: CallToolResult): ParsedEnvelope {
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : undefined;
  if (text === undefined) {
    throw new Error(`Response had no text content block: ${JSON.stringify(result).slice(0, 200)}`);
  }
  if (result.isError === true) {
    throw new Error(text.slice(0, 300));
  }

  const envelope = JSON.parse(text) as {
    success?: boolean;
    data?: unknown;
    error?: { message?: string } | string;
  };

  let errorMessage: string | undefined;
  if (typeof envelope.error === 'string') errorMessage = envelope.error;
  else if (envelope.error?.message !== undefined) errorMessage = envelope.error.message;

  return {
    success: envelope.success === true,
    // Compare the whole envelope, not just `data` — the deviations we care about
    // (top-level `hint`, `data` alongside `error`) live outside it.
    data: envelope,
    errorMessage,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ─── the run ────────────────────────────────────────────────────────────────

export async function runConformance(
  token: StoredToken,
  log: (msg: string) => void,
): Promise<ConformanceReport> {
  assertListsDisjoint();
  assertProbesSafe();

  const report: ConformanceReport = {
    ranAt: new Date().toISOString(),
    tokenScope: token.scope,
    toolListDiff: [],
    outcomes: [],
  };

  // Live and mock ids differ (different catalogues), so each gets its own context.
  const liveCtx: ProbeContext = { addressId: undefined, restaurantId: undefined, dishQuery: undefined };
  const mockCtx: ProbeContext = { addressId: undefined, restaurantId: undefined, dishQuery: undefined };

  // Sequential domain init — the docs are explicit that parallel connection to
  // /food + /im multiplies auth events and is the top cause of rate-limit blocks.
  for (const domain of ['food', 'instamart'] as const) {
    log('');
    log(`── ${domain} ───────────────────────────────`);

    let live: Callable | undefined;
    let mock: Callable | undefined;
    try {
      log(`  connecting to ${SWIGGY_BASE}${DOMAIN_PATH[domain]} …`);
      live = await liveClient(domain, token);
      mock = await mockClient(domain);

      const liveTools = (await live.listTools()).sort();
      const mockTools = (await mock.listTools()).sort();
      report.toolListDiff.push({
        domain,
        liveOnly: liveTools.filter((t) => !mockTools.includes(t)),
        mockOnly: mockTools.filter((t) => !liveTools.includes(t)),
        shared: liveTools.filter((t) => mockTools.includes(t)).length,
      });
      log(`  live exposes ${liveTools.length} tools; mock exposes ${mockTools.length}`);

      for (const probe of PROBES.filter((p) => p.domain === domain)) {
        report.outcomes.push(await runProbe(probe, live, mock, liveCtx, mockCtx, log));
        await sleep(CALL_SPACING_MS);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      log(`  ✗ ${domain}: ${detail}`);
      for (const probe of PROBES.filter((p) => p.domain === domain)) {
        if (report.outcomes.some((o) => o.probe === probe.name)) continue;
        report.outcomes.push({
          probe: probe.name,
          tool: probe.tool,
          domain,
          status: 'transport-error',
          detail,
          findings: [],
        });
      }
    } finally {
      await live?.close().catch(() => undefined);
      await mock?.close().catch(() => undefined);
    }
  }

  return report;
}

async function runProbe(
  probe: Probe,
  live: Callable,
  mock: Callable,
  liveCtx: ProbeContext,
  mockCtx: ProbeContext,
  log: (msg: string) => void,
): Promise<ProbeOutcome> {
  const base: ProbeOutcome = {
    probe: probe.name,
    tool: probe.tool,
    domain: probe.domain,
    status: 'skipped',
    findings: [],
  };

  const liveArgs = probe.args(liveCtx);
  if (liveArgs === undefined) {
    log(`  ⊘ ${probe.name} — skipped (prerequisite not resolved)`);
    return { ...base, detail: 'prerequisite not resolved' };
  }

  let liveParsed: ParsedEnvelope;
  try {
    liveParsed = parseEnvelope(await live.call(probe.tool, liveArgs));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    log(`  ✗ ${probe.name} — live call failed: ${detail}`);
    return { ...base, status: 'live-error', detail };
  }

  if (liveParsed.success) probe.harvest?.(extractData(liveParsed.data), liveCtx);

  // Mirror the call against the mock using the mock's own ids.
  const mockArgs = probe.args(mockCtx);
  let mockParsed: ParsedEnvelope | undefined;
  if (mockArgs !== undefined) {
    try {
      mockParsed = parseEnvelope(await mock.call(probe.tool, mockArgs));
      if (mockParsed.success) probe.harvest?.(extractData(mockParsed.data), mockCtx);
    } catch (err) {
      mockParsed = undefined;
      log(`  ! ${probe.name} — mock call failed: ${err instanceof Error ? err.message : ''}`);
    }
  }

  const liveShape = shapeOf(liveParsed.data);
  const mockShape = mockParsed ? shapeOf(mockParsed.data) : undefined;
  const findings = mockShape ? diffShapes(liveShape, mockShape) : [];

  const outcome: ProbeOutcome = {
    ...base,
    status: 'compared',
    liveShape,
    liveSuccess: liveParsed.success,
    findings,
    ...(mockShape ? { mockShape } : {}),
    ...(mockParsed ? { mockSuccess: mockParsed.success } : {}),
    ...(liveParsed.errorMessage === undefined
      ? {}
      : { liveErrorMessage: liveParsed.errorMessage }),
    ...(mockParsed?.errorMessage === undefined
      ? {}
      : { mockErrorMessage: mockParsed.errorMessage }),
  };

  const high = findings.filter((f) => f.severity === 'high').length;
  const mark = high > 0 ? '✗' : findings.length > 0 ? '~' : '✓';
  const summary =
    findings.length === 0
      ? 'shapes match'
      : `${findings.length} difference(s)${high > 0 ? `, ${high} high` : ''}`;
  log(
    `  ${mark} ${probe.name} — live success=${String(liveParsed.success)}; ${summary}` +
      (liveParsed.errorMessage ? ` — "${liveParsed.errorMessage}"` : ''),
  );

  return outcome;
}

/** Probes harvest from `data`, but we shape-compare the full envelope. */
function extractData(envelope: unknown): unknown {
  if (typeof envelope === 'object' && envelope !== null && 'data' in envelope) {
    return envelope.data;
  }
  return envelope;
}
