import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock } from '@bawarchi/swiggy-mcp-mock';
import { SWIGGY_BASE } from './oauth.js';
import type { StoredToken } from './oauth.js';
import type { Domain } from './probes.js';

/**
 * Capturing and diffing tool **input** schemas.
 *
 * This turned out to matter more than expected. `tools/list` is not a tool
 * call — it needs no arguments, mutates nothing, and costs nothing. Which means
 * the *input* half of the write path is verifiable read-only, even though its
 * responses are not.
 *
 * That closes a real gap: the first capture showed live `update_food_cart`
 * takes `cartItems[].menu_item_id`, while the mock had invented `itemId`. No
 * amount of response-shape conformance would have caught that, because we can
 * never call the tool against production.
 *
 * Schemas are public API definitions and carry no personal data, so they are
 * committed verbatim.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_DIR = join(HERE, '..', 'schemas');

const DOMAIN_PATH: Record<Domain, string> = { food: '/food', instamart: '/im' };

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** The JSON Schema subset Swiggy actually uses — verified against live. */
export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  additionalProperties?: boolean | JsonSchema;
  /** Zod emits unions this way; Swiggy emits them as `type: [a, b]`. Same thing. */
  anyOf?: JsonSchema[];
  /** zod-to-json-schema deduplicates identical subschemas into local refs. */
  $ref?: string;
}

export interface CapturedSchemas {
  domain: Domain;
  capturedAt: string;
  tools: ToolSchema[];
}

function asTransport(t: unknown): Parameters<Client['connect']>[0] {
  return t as Parameters<Client['connect']>[0];
}

async function listLive(domain: Domain, token: StoredToken): Promise<ToolSchema[]> {
  const transport = new StreamableHTTPClientTransport(
    new URL(`${SWIGGY_BASE}${DOMAIN_PATH[domain]}`),
    { requestInit: { headers: { Authorization: `${token.tokenType} ${token.accessToken}` } } },
  );
  const client = new Client({ name: 'bawarchi-schemas', version: '0.1.0' });
  await client.connect(asTransport(transport));
  try {
    const { tools } = await client.listTools();
    return tools
      .map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema as JsonSchema,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
  }
}

async function listMock(domain: Domain): Promise<ToolSchema[]> {
  const mock = createMock({ seed: 'schemas' });
  const server = mock.server(domain);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'schema-mock', version: '0.1.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { tools } = await client.listTools();
    return tools
      .map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema as JsonSchema,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close();
    await server.close();
  }
}

export async function captureSchemas(
  token: StoredToken,
  log: (msg: string) => void,
): Promise<string[]> {
  await mkdir(SCHEMA_DIR, { recursive: true });
  const written: string[] = [];

  for (const domain of ['food', 'instamart'] as const) {
    const tools = await listLive(domain, token);
    const payload: CapturedSchemas = {
      domain,
      capturedAt: new Date().toISOString().slice(0, 10),
      tools,
    };
    const path = join(SCHEMA_DIR, `${domain}.json`);
    await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`);
    written.push(path);
    log(`  ✓ ${domain}: ${tools.length} tool schemas → ${path}`);
  }

  return written;
}

export async function loadSchemas(domain: Domain): Promise<CapturedSchemas> {
  const raw = await readFile(join(SCHEMA_DIR, `${domain}.json`), 'utf8');
  return JSON.parse(raw) as CapturedSchemas;
}

// ─── diffing inputs ─────────────────────────────────────────────────────────

/**
 * Inline every `$ref` before comparing.
 *
 * zod-to-json-schema collapses identical subschemas into JSON Pointers, so the
 * mock's `variantsV2[].group_id` is emitted as a ref to `variants[].variation_id`
 * rather than as a type. Swiggy's schemas are fully inlined, so without this the
 * differ reports every deduplicated field as `unknown` and flags it high.
 */
function resolveRefs(schema: JsonSchema, root: JsonSchema, depth = 0): JsonSchema {
  // Refs can nest; the bound is a cycle guard, not a real limit.
  if (depth > 20) return schema;

  if (schema.$ref !== undefined) {
    const target = pointerTo(schema.$ref, root);
    return target ? resolveRefs(target, root, depth + 1) : schema;
  }

  const out: JsonSchema = { ...schema };
  if (schema.properties) {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, resolveRefs(v, root, depth + 1)]),
    );
  }
  if (schema.items) out.items = resolveRefs(schema.items, root, depth + 1);
  if (schema.anyOf) out.anyOf = schema.anyOf.map((v) => resolveRefs(v, root, depth + 1));
  return out;
}

function pointerTo(ref: string, root: JsonSchema): JsonSchema | undefined {
  if (!ref.startsWith('#/')) return undefined;
  let node: unknown = root;
  for (const rawSegment of ref.slice(2).split('/')) {
    const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return typeof node === 'object' && node !== null ? node : undefined;
}

export interface SchemaFinding {
  tool: string;
  path: string;
  kind:
    | 'PARAM_MISSING_IN_MOCK'
    | 'PARAM_UNCONFIRMED_IN_LIVE'
    | 'PARAM_TYPE_MISMATCH'
    | 'REQUIRED_MISMATCH';
  live: string | undefined;
  mock: string | undefined;
  /** A wrong parameter name means every call fails — always high. */
  severity: 'high' | 'medium';
}

function typeOf(schema: JsonSchema | undefined): string {
  if (!schema) return '∅';
  if (schema.anyOf) {
    // Normalise to the same `a|b` spelling Swiggy uses, sorted so the
    // comparison is order-insensitive.
    return [...new Set(schema.anyOf.map(typeOf))].sort().join('|');
  }
  const t = Array.isArray(schema.type)
    ? [...schema.type].sort().join('|')
    : (schema.type ?? 'unknown');
  if (t === 'array' && schema.items) return `array<${typeOf(schema.items)}>`;
  if (t === 'object' && schema.properties) {
    return `object{${Object.keys(schema.properties).sort().join(',')}}`;
  }
  return t;
}

/** `string|number` and `number|string` describe the same contract. */
function normaliseUnion(type: string): string {
  return type.includes('|') ? type.split('|').sort().join('|') : type;
}

function diffObject(
  tool: string,
  live: JsonSchema | undefined,
  mock: JsonSchema | undefined,
  path: string,
  out: SchemaFinding[],
): void {
  if (!live || !mock) return;

  const liveProps = live.properties ?? {};
  const mockProps = mock.properties ?? {};
  const keys = new Set([...Object.keys(liveProps), ...Object.keys(mockProps)]);

  for (const key of [...keys].sort()) {
    const liveChild = liveProps[key];
    const mockChild = mockProps[key];
    const childPath = `${path}.${key}`;

    if (liveChild && !mockChild) {
      out.push({
        tool,
        path: childPath,
        kind: 'PARAM_MISSING_IN_MOCK',
        live: typeOf(liveChild),
        mock: undefined,
        severity: (live.required ?? []).includes(key) ? 'high' : 'medium',
      });
      continue;
    }
    if (mockChild && !liveChild) {
      out.push({
        tool,
        path: childPath,
        kind: 'PARAM_UNCONFIRMED_IN_LIVE',
        live: undefined,
        mock: typeOf(mockChild),
        // A parameter production does not accept means callers built on the
        // mock send something the real server ignores or rejects.
        severity: 'high',
      });
      continue;
    }
    if (liveChild && mockChild) {
      const liveType = normaliseUnion(typeOf(liveChild));
      const mockType = normaliseUnion(typeOf(mockChild));
      // Live often accepts `string|number` where the mock is stricter; that is
      // a widening, not a break, so only flag genuine incompatibility.
      const liveAccepts = new Set(liveType.split('|'));
      // `integer` is a narrowing of `number`, which zod emits for `.int()`.
      // A stricter mock cannot let a caller build something live rejects, so
      // this direction is safe and not worth reporting.
      if (liveAccepts.has('number') && mockType === 'integer') liveAccepts.add('integer');
      if (!liveType.startsWith('object') && !liveType.startsWith('array')) {
        if (!liveAccepts.has(mockType) && liveType !== mockType) {
          out.push({
            tool,
            path: childPath,
            kind: 'PARAM_TYPE_MISMATCH',
            live: liveType,
            mock: mockType,
            severity: 'high',
          });
        }
      }
      diffObject(tool, liveChild, mockChild, childPath, out);
      if (liveChild.items && mockChild.items) {
        diffObject(tool, liveChild.items, mockChild.items, `${childPath}[]`, out);
      }
    }
  }

  const liveRequired = new Set(live.required ?? []);
  const mockRequired = new Set(mock.required ?? []);
  for (const key of liveRequired) {
    if (!mockRequired.has(key) && mockProps[key]) {
      out.push({
        tool,
        path: `${path}.${key}`,
        kind: 'REQUIRED_MISMATCH',
        live: 'required',
        mock: 'optional',
        // A caller built against the mock omits it and every live call fails.
        severity: 'high',
      });
    }
  }
}

export async function diffSchemas(
  domain: Domain,
  token: StoredToken,
): Promise<{ findings: SchemaFinding[]; liveCount: number; mockCount: number }> {
  const [live, mock] = [await listLive(domain, token), await listMock(domain)];
  const mockByName = new Map(mock.map((t) => [t.name, t]));
  const findings: SchemaFinding[] = [];

  for (const liveTool of live) {
    const mockTool = mockByName.get(liveTool.name);
    if (!mockTool) continue; // tool-inventory diff already covers this
    diffObject(
      liveTool.name,
      resolveRefs(liveTool.inputSchema, liveTool.inputSchema),
      resolveRefs(mockTool.inputSchema, mockTool.inputSchema),
      '$',
      findings,
    );
  }

  return { findings, liveCount: live.length, mockCount: mock.length };
}
