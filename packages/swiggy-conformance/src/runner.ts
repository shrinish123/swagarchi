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
import { diffShapes, mergeShapes, shapeOf } from './shape.js';
import type { Finding, Shape } from './shape.js';

/**
 * Paths we have OBSERVED in production at least once, but which do not appear
 * in every sample. Live catalogues are heterogeneous — some menu categories
 * carry `subcategories` instead of `items`, some products have badges — so
 * whether a run sees them depends on which restaurant the search happened to
 * return.
 *
 * Without this, a run that samples a plain restaurant reports the mock's
 * (correct) modelling of the other shape as UNCONFIRMED_IN_LIVE, at high
 * severity, and CI flaps. Each entry needs a note saying where it was seen.
 */
const OBSERVED_LIVE_PATHS: Array<{ path: RegExp; seen: string }> = [
  {
    path: /^\$\.categories\[\]\.(subcategories|totalSubcategories)$/,
    seen: 'get_restaurant_menu on a restaurant whose categories nest subcategories',
  },
  {
    path: /^\$\.(products|similarProducts)\[\]\.badges$/,
    seen: 'search_products — bestseller badges appear on some products only',
  },
  {
    path: /^\$\.items\[\]\.isVeg$/,
    seen:
      'scoped search_menu — present in one sample and absent in the next, so ' +
      'production genuinely treats it as optional rather than always-present',
  },
];

/** Polite spacing between live calls — well inside the 70/min quota. */
const CALL_SPACING_MS = 400;

const DOMAIN_PATH: Record<Domain, string> = { food: '/food', instamart: '/im' };

export interface ProbeOutcome {
  probe: string;
  tool: string;
  domain: Domain;
  status: 'compared' | 'skipped' | 'live-error' | 'transport-error' | 'live-empty';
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
  /** How each side delivered the payload. A mismatch is a high-severity bug. */
  liveDelivery?: DeliveryObserved;
  mockDelivery?: DeliveryObserved;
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
/** True when the payload carries no fields at all — `{}` or an empty array. */
function isEmptyPayload(shape: Shape): boolean {
  if (shape.kind === 'object') return Object.keys(shape.fields).length === 0;
  if (shape.kind === 'array') return shape.of === undefined;
  return false;
}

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

type DeliveryObserved = 'structured' | 'envelope' | 'prose';

interface ParsedEnvelope {
  success: boolean;
  data: unknown;
  errorMessage: string | undefined;
  delivery: DeliveryObserved;
}

/**
 * Read a response the way a real client must. Production uses two delivery
 * modes, sometimes within one server (ADR 0005), so this is a three-step rule:
 *
 *   1. `structuredContent` present → that IS the payload, unwrapped
 *   2. else the text block parses as JSON → unwrap `{success, data, message}`
 *   3. else the text is prose → a message-only result
 *
 * The first conformance run assumed step 2 always applied and died on
 * `Unexpected token 'F', "Found 2 sa"...`. That failure is why this exists.
 */
function parseEnvelope(result: CallToolResult): ParsedEnvelope {
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : '';

  if (result.isError === true) {
    throw new Error(text.slice(0, 300));
  }

  if (result.structuredContent !== undefined) {
    return {
      success: true,
      data: result.structuredContent,
      errorMessage: undefined,
      delivery: 'structured',
    };
  }

  try {
    const envelope = JSON.parse(text) as {
      success?: boolean;
      data?: unknown;
      error?: { message?: string } | string;
    };
    if (typeof envelope === 'object' && envelope !== null && 'success' in envelope) {
      let errorMessage: string | undefined;
      if (typeof envelope.error === 'string') errorMessage = envelope.error;
      else if (envelope.error?.message !== undefined) errorMessage = envelope.error.message;
      return {
        success: envelope.success === true,
        // Compare `data`, not the wrapper — the wrapper is what differs between
        // modes, and comparing it would drown the real field diffs.
        data: envelope.data,
        errorMessage,
        delivery: 'envelope',
      };
    }
  } catch {
    /* prose */
  }

  // Prose with no payload. For live this is usually a domain failure; the text
  // is the only signal, so keep it verbatim for the classifier.
  return { success: false, data: undefined, errorMessage: text.slice(0, 300), delivery: 'prose' };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ─── the run ────────────────────────────────────────────────────────────────

/**
 * How many times each live probe is sampled before its shape is fixed.
 *
 * Three, not one: enough for a conditional field to show up at least once,
 * few enough to stay well inside the 70 req/min/server budget (13 probes × 3
 * is 39 calls across two servers). Every call is read-only — `assertProbesSafe`
 * is what guarantees that, and it runs before any of this.
 */
const LIVE_SAMPLES = 3;

export async function runConformance(
  token: StoredToken,
  log: (msg: string) => void,
  samples: number = LIVE_SAMPLES,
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
        report.outcomes.push(
          await runProbe(probe, live, mock, liveCtx, mockCtx, log, samples),
        );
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
  samples: number,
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

  // Sample live more than once and union the shapes.
  //
  // One response cannot establish a contract. A field missing from a single
  // sample may be conditional on the query, the account, the catalogue, or
  // which variant of the tool ran — and on 2026-08-16 a one-shot run reported
  // five separate divergences that were all exactly that, two of which nearly
  // had correct behaviour deleted out of the mock to satisfy them.
  //
  // Sampling does not make absence provable. It makes it *worth something*:
  // "absent from every one of N samples" is a signal, where "absent from the
  // one I took" was noise wearing the same label.
  const liveShapes: Shape[] = [];
  let liveParsed: ParsedEnvelope | undefined;

  for (let attempt = 0; attempt < samples; attempt += 1) {
    try {
      const parsed = parseEnvelope(await live.call(probe.tool, liveArgs));
      // The first sample is the one reported and recorded, so a fixture stays
      // a real single response rather than a synthetic union of several.
      liveParsed ??= parsed;
      if (parsed.success) liveShapes.push(shapeOf(parsed.data));
    } catch (err) {
      if (attempt === 0) {
        const detail = err instanceof Error ? err.message : String(err);
        log(`  ✗ ${probe.name} — live call failed: ${detail}`);
        return { ...base, status: 'live-error', detail };
      }
      // A later sample failing is not fatal; carry on with what we have.
      break;
    }
  }

  if (liveParsed === undefined) {
    return { ...base, status: 'live-error', detail: 'no live response' };
  }

  if (liveParsed.success) probe.harvest?.(liveParsed.data, liveCtx);

  // Mirror the call against the mock using the mock's own ids.
  const mockArgs = probe.args(mockCtx);
  let mockParsed: ParsedEnvelope | undefined;
  if (mockArgs !== undefined) {
    try {
      mockParsed = parseEnvelope(await mock.call(probe.tool, mockArgs));
      if (mockParsed.success) probe.harvest?.(mockParsed.data, mockCtx);
    } catch (err) {
      mockParsed = undefined;
      log(`  ! ${probe.name} — mock call failed: ${err instanceof Error ? err.message : ''}`);
    }
  }

  const liveShape =
    liveShapes.length > 0 ? liveShapes.reduce(mergeShapes) : shapeOf(liveParsed.data);
  const mockShape = mockParsed ? shapeOf(mockParsed.data) : undefined;

  // A live payload with no fields tells us nothing about the contract — this
  // account simply has no coupons, no orders, whatever. Diffing against it
  // would report every real field as UNCONFIRMED_IN_LIVE and tempt us to "fix"
  // the mock by deleting correct fields. Report it as unverifiable instead.
  if (isEmptyPayload(liveShape)) {
    log(`  ⊘ ${probe.name} — live returned an empty payload; shape unverifiable`);
    return {
      ...base,
      status: 'live-empty',
      detail: 'live payload was empty — this account has no data for this tool',
      liveShape,
      liveSuccess: liveParsed.success,
      liveDelivery: liveParsed.delivery,
      ...(mockShape ? { mockShape } : {}),
    };
  }

  const findings = (mockShape ? diffShapes(liveShape, mockShape) : []).filter((finding) => {
    if (finding.kind !== 'UNCONFIRMED_IN_LIVE') return true;
    // Someone has already gone and checked this path against production and
    // written down where they saw it. Dropped rather than reported: it is not
    // an open question, and leaving it in the output invites the next person
    // to re-investigate a thing that is already settled.
    //
    // (This used to downgrade the severity to 'low'. Once the default for an
    // unprovable finding became 'info', that downgrade started *promoting*
    // known-good paths above unknown ones — precisely backwards.)
    return !OBSERVED_LIVE_PATHS.some((entry) => entry.path.test(finding.path));
  });

  // A delivery-mode mismatch means the mock's table is wrong — worth flagging
  // separately, because it breaks a client before any field diff matters.
  if (mockParsed && mockParsed.delivery !== liveParsed.delivery) {
    findings.unshift({
      kind: 'TYPE_MISMATCH',
      path: '$<delivery-mode>',
      live: liveParsed.delivery,
      mock: mockParsed.delivery,
      severity: 'high',
    });
  }

  const outcome: ProbeOutcome = {
    ...base,
    status: 'compared',
    liveShape,
    liveSuccess: liveParsed.success,
    liveDelivery: liveParsed.delivery,
    findings,
    ...(mockParsed ? { mockDelivery: mockParsed.delivery } : {}),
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
