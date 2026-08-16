import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SWIGGY_BASE } from './oauth.js';
import type { StoredToken } from './oauth.js';
import { ERROR_PROBES, PROBES, assertProbesSafe } from './probes.js';
import type { Domain, ProbeContext } from './probes.js';
import { assertListsDisjoint, assertReadOnly } from './safety.js';
import {
  buildSubstitutions,
  emptyFacts,
  harvestFacts,
  sanitize,
  scanForLeaks,
} from './sanitize.js';
import type { AccountFacts, Leak, Substitution } from './sanitize.js';

/**
 * Records real production responses as sanitized fixtures.
 *
 * These exist so `swiggy-kit`'s normalizer can be tested against **what Swiggy
 * actually sends**, rather than against our mock — which would make the kit's
 * correctness depend on our guesses. The mock stays for faults and state, where
 * we control the scenario and guessing does not matter.
 *
 * The full `CallToolResult` is captured, not just the payload, because choosing
 * the right delivery mode (prose+structuredContent vs JSON-in-text) is part of
 * the normalizer's job.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = join(HERE, '..', 'fixtures');

export interface Fixture {
  /** Probe name — distinguishes `search_restaurants` from its error variant. */
  name?: string;
  /** True when this was recorded with deliberately-invalid arguments. */
  isErrorCase?: boolean;
  tool: string;
  domain: Domain;
  /** ISO date of capture — fixtures go stale as Swiggy changes. */
  recordedAt: string;
  /** Arguments used, already sanitized. */
  request: Record<string, unknown>;
  /** The delivery mode this response used, for quick assertion. */
  delivery: 'structured' | 'envelope' | 'prose';
  /** The sanitized MCP result, verbatim in structure. */
  result: CallToolResult;
}

const DOMAIN_PATH: Record<Domain, string> = { food: '/food', instamart: '/im' };
const CALL_SPACING_MS = 400;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function asTransport(t: unknown): Parameters<Client['connect']>[0] {
  return t as Parameters<Client['connect']>[0];
}

function deliveryOf(result: CallToolResult): Fixture['delivery'] {
  // Envelope is checked FIRST, before `structuredContent`. It used to be the
  // other way round, which was safe only while the two were mutually
  // exclusive — and since 2026-08-16 they are not: an Instamart failure ships
  // the envelope in the text block AND repeats it in `structuredContent`, so
  // a structuredContent-first check labelled those fixtures 'structured' and
  // hid the very mode they were recorded to demonstrate.
  //
  // A text block that parses to JSON carrying `success` is unambiguous;
  // `structuredContent` present is not.
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : '';
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed === 'object' && parsed !== null && 'success' in parsed) return 'envelope';
  } catch {
    /* not JSON — prose or structured */
  }
  if (result.structuredContent !== undefined) return 'structured';
  return 'prose';
}

export interface RecordResult {
  written: string[];
  skipped: Array<{ probe: string; reason: string }>;
  leaks: Leak[];
  substitutions: Substitution[];
}

export async function recordFixtures(
  token: StoredToken,
  log: (msg: string) => void,
): Promise<RecordResult> {
  assertListsDisjoint();
  assertProbesSafe();

  const raw: Array<{
    name: string;
    tool: string;
    domain: Domain;
    args: Record<string, unknown>;
    result: CallToolResult;
    isErrorCase: boolean;
  }> = [];
  const facts: AccountFacts = emptyFacts();
  const skipped: RecordResult['skipped'] = [];
  const ctx: ProbeContext = {
    addressId: undefined,
    restaurantId: undefined,
    dishQuery: undefined,
  };

  // Pass 1 — capture everything, harvesting identifying values as we go.
  for (const domain of ['food', 'instamart'] as const) {
    log('');
    log(`── ${domain} ───────────────────────────────`);

    const transport = new StreamableHTTPClientTransport(
      new URL(`${SWIGGY_BASE}${DOMAIN_PATH[domain]}`),
      { requestInit: { headers: { Authorization: `${token.tokenType} ${token.accessToken}` } } },
    );
    const client = new Client({ name: 'bawarchi-recorder', version: '0.1.0' });
    await client.connect(asTransport(transport));

    try {
      const forDomain = [
        ...PROBES.filter((p) => p.domain === domain).map((p) => ({ probe: p, isErrorCase: false })),
        ...ERROR_PROBES.filter((p) => p.domain === domain).map((p) => ({
          probe: p,
          isErrorCase: true,
        })),
      ];

      for (const { probe, isErrorCase } of forDomain) {
        const args = probe.args(ctx);
        if (args === undefined) {
          log(`  ⊘ ${probe.name} — prerequisite not resolved`);
          skipped.push({ probe: probe.name, reason: 'prerequisite not resolved' });
          continue;
        }

        assertReadOnly(probe.tool);
        try {
          const result = (await client.callTool({
            name: probe.tool,
            arguments: args,
          })) as CallToolResult;

          // An error result is the point for ERROR_PROBES, and a problem for
          // the rest.
          if (result.isError === true && !isErrorCase) {
            log(`  ✗ ${probe.name} — unexpected tool error, not recorded`);
            skipped.push({ probe: probe.name, reason: 'tool returned isError' });
            continue;
          }
          if (result.isError !== true && isErrorCase) {
            log(`  ✗ ${probe.name} — expected an error, got success; not recorded`);
            skipped.push({ probe: probe.name, reason: 'expected isError, got success' });
            continue;
          }

          harvestFacts(result.structuredContent, facts);
          // Prose carries the same identifiers; harvest from the payload only,
          // then substitute across both so they stay consistent.
          raw.push({ name: probe.name, tool: probe.tool, domain, args, result, isErrorCase });
          if (!isErrorCase && probe.harvest) {
            probe.harvest(result.structuredContent ?? parseTextPayload(result), ctx);
          }

          log(`  ✓ ${probe.name} — captured (${isErrorCase ? 'error' : deliveryOf(result)})`);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          log(`  ✗ ${probe.name} — ${reason}`);
          skipped.push({ probe: probe.name, reason });
        }
        await sleep(CALL_SPACING_MS);
      }
    } finally {
      await client.close();
    }
  }

  // Pass 2 — sanitize with one map built from everything we saw, so the same
  // real value maps to the same placeholder in every fixture.
  const substitutions = buildSubstitutions(facts);
  log('');
  log(`  Built ${substitutions.length} substitution(s) from the live account:`);
  for (const label of new Set(substitutions.map((s) => s.label))) {
    const count = substitutions.filter((s) => s.label === label).length;
    log(`    ${label}: ${count}`);
  }

  const fixtures = raw.map<Fixture>((entry) => ({
    name: entry.name,
    isErrorCase: entry.isErrorCase,
    tool: entry.tool,
    domain: entry.domain,
    recordedAt: new Date().toISOString().slice(0, 10),
    request: sanitize(entry.args, substitutions),
    delivery: deliveryOf(entry.result),
    result: sanitize(entry.result, substitutions),
  }));

  // Pass 3 — verify. One leak anywhere and nothing gets written.
  const serialized = JSON.stringify(fixtures);
  const leaks = scanForLeaks(serialized, facts, substitutions);
  if (leaks.length > 0) {
    return { written: [], skipped, leaks, substitutions };
  }

  await mkdir(FIXTURE_DIR, { recursive: true });
  const written: string[] = [];
  for (const fixture of fixtures) {
    const dir = join(FIXTURE_DIR, fixture.domain);
    await mkdir(dir, { recursive: true });
    // Error variants get their own file, so a tool can have both.
    const base = (fixture.name ?? fixture.tool).split('/').pop() ?? fixture.tool;
    const path = join(dir, `${base}.json`);
    await writeFile(path, `${JSON.stringify(fixture, null, 2)}\n`);
    written.push(path);
  }

  return { written, skipped, leaks: [], substitutions };
}

function parseTextPayload(result: CallToolResult): unknown {
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : '';
  try {
    const envelope = JSON.parse(text) as { data?: unknown };
    return envelope.data;
  } catch {
    return undefined;
  }
}

// ─── loading, for downstream test suites ────────────────────────────────────

/**
 * Load every recorded fixture. `swiggy-kit` uses this to test its normalizer
 * against real production output instead of against the mock.
 */
export async function loadFixtures(domain?: Domain): Promise<Fixture[]> {
  const domains: Domain[] = domain ? [domain] : ['food', 'instamart'];
  const out: Fixture[] = [];
  for (const d of domains) {
    let names: string[];
    try {
      names = await readdir(join(FIXTURE_DIR, d));
    } catch {
      continue;
    }
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      const raw = await readFile(join(FIXTURE_DIR, d, name), 'utf8');
      out.push(JSON.parse(raw) as Fixture);
    }
  }
  return out.sort((a, b) => `${a.domain}/${a.tool}`.localeCompare(`${b.domain}/${b.tool}`));
}

export async function loadFixture(domain: Domain, tool: string): Promise<Fixture> {
  const raw = await readFile(join(FIXTURE_DIR, domain, `${tool}.json`), 'utf8');
  return JSON.parse(raw) as Fixture;
}
