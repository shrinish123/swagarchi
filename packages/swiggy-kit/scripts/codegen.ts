#!/usr/bin/env node
/**
 * Generates `src/generated/tools.ts` from the tool schemas captured off live
 * production by `@bawarchi/swiggy-conformance`.
 *
 * Hand-writing these would repeat the mistake the schema diff just caught: the
 * mock had invented `cartItems[].itemId` where live wants `menu_item_id`.
 * Generating from the captured schemas makes that class of error impossible —
 * the types cannot drift from what the server accepts, because they *are* what
 * the server accepts.
 *
 *   pnpm --filter @bawarchi/swiggy-kit codegen
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = join(HERE, '..', '..', 'swiggy-conformance', 'schemas');
const OUT = join(HERE, '..', 'src', 'generated', 'tools.ts');
const OUT_SCHEMAS = join(HERE, '..', 'src', 'generated', 'schemas.ts');

interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  $ref?: string;
}

interface Captured {
  domain: 'food' | 'instamart';
  capturedAt: string;
  tools: Array<{ name: string; description: string; inputSchema: JsonSchema }>;
}

function pointerTo(ref: string, root: JsonSchema): JsonSchema | undefined {
  if (!ref.startsWith('#/')) return undefined;
  let node: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return typeof node === 'object' && node !== null ? node : undefined;
}

/** JSON Schema → TypeScript, for the subset Swiggy actually uses. */
function toType(schema: JsonSchema, root: JsonSchema, indent: string, depth = 0): string {
  if (depth > 12) return 'unknown';
  if (schema.$ref !== undefined) {
    const target = pointerTo(schema.$ref, root);
    return target ? toType(target, root, indent, depth + 1) : 'unknown';
  }
  if (schema.enum) {
    return schema.enum.map((v) => (typeof v === 'string' ? `'${v}'` : String(v))).join(' | ');
  }
  if (schema.anyOf) {
    return [...new Set(schema.anyOf.map((s) => toType(s, root, indent, depth + 1)))].join(' | ');
  }

  const types = Array.isArray(schema.type) ? schema.type : [schema.type ?? 'unknown'];
  const mapped = types.map((t) => {
    switch (t) {
      case 'string':
        return 'string';
      case 'number':
      case 'integer':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'null':
        return 'null';
      case 'array':
        return schema.items ? `Array<${toType(schema.items, root, indent, depth + 1)}>` : 'unknown[]';
      case 'object':
        return objectType(schema, root, indent, depth + 1);
      default:
        return 'unknown';
    }
  });
  return [...new Set(mapped)].join(' | ');
}

function objectType(schema: JsonSchema, root: JsonSchema, indent: string, depth: number): string {
  const props = schema.properties;
  if (!props || Object.keys(props).length === 0) return 'Record<string, unknown>';

  const required = new Set(schema.required ?? []);
  const inner = `${indent}  `;
  const lines: string[] = [];

  for (const [key, child] of Object.entries(props)) {
    const doc = child.description?.replace(/\s+/g, ' ').trim();
    if (doc) lines.push(`${inner}/** ${doc.length > 160 ? `${doc.slice(0, 157)}…` : doc} */`);
    const optional = required.has(key) ? '' : '?';
    // Keys like `menu_item_id` are valid identifiers; quote anything else.
    const safeKey = /^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${key}'`;
    lines.push(`${inner}${safeKey}${optional}: ${toType(child, root, inner, depth)};`);
  }

  return `{\n${lines.join('\n')}\n${indent}}`;
}

function typeNameFor(domain: string, tool: string): string {
  const pascal = tool
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  const prefix = domain === 'food' ? 'Food' : 'Instamart';
  return `${prefix}${pascal}Input`;
}

async function main(): Promise<void> {
  const out: string[] = [];
  const captures: Captured[] = [];

  for (const domain of ['food', 'instamart'] as const) {
    const raw = await readFile(join(SCHEMA_DIR, `${domain}.json`), 'utf8');
    captures.push(JSON.parse(raw) as Captured);
  }

  out.push('/**');
  out.push(' * GENERATED FILE — do not edit by hand.');
  out.push(' *');
  out.push(' * Produced by `pnpm --filter @bawarchi/swiggy-kit codegen` from the tool');
  out.push(' * schemas captured off live production. Regenerate after');
  out.push(' * `pnpm conformance:schemas`.');
  out.push(' *');
  out.push(` * Source capture dates: ${captures.map((c) => `${c.domain} ${c.capturedAt}`).join(', ')}`);
  out.push(' */');
  out.push('');

  for (const capture of captures) {
    out.push(
      `// ─── ${capture.domain} (${capture.tools.length} tools, captured ${capture.capturedAt}) ───`,
    );
    out.push('');
    for (const tool of capture.tools) {
      const name = typeNameFor(capture.domain, tool.name);
      const desc = tool.description.replace(/\s+/g, ' ').trim();
      out.push('/**');
      out.push(` * \`${tool.name}\` — ${desc.length > 200 ? `${desc.slice(0, 197)}…` : desc}`);
      out.push(' */');
      out.push(`export type ${name} = ${objectType(tool.inputSchema, tool.inputSchema, '', 0)};`);
      out.push('');
    }
  }

  for (const capture of captures) {
    const label = capture.domain === 'food' ? 'Food' : 'Instamart';
    out.push(`/** Every tool the live ${capture.domain} server exposes. */`);
    out.push(`export type ${label}ToolName =`);
    out.push(capture.tools.map((t) => `  | '${t.name}'`).join('\n'));
    out.push(';');
    out.push('');
    out.push(`export interface ${label}ToolInputs {`);
    for (const tool of capture.tools) {
      out.push(`  ${tool.name}: ${typeNameFor(capture.domain, tool.name)};`);
    }
    out.push('}');
    out.push('');
    out.push(
      `export const ${capture.domain.toUpperCase()}_TOOLS = [\n` +
        capture.tools.map((t) => `  '${t.name}',`).join('\n') +
        `\n] as const satisfies readonly ${label}ToolName[];`,
    );
    out.push('');
  }

  out.push('export type SwiggyDomain = "food" | "instamart";');
  out.push('');
  out.push('/** Tool inputs keyed by domain, for a single generic `call` signature. */');
  out.push('export interface ToolInputsByDomain {');
  out.push('  food: FoodToolInputs;');
  out.push('  instamart: InstamartToolInputs;');
  out.push('}');
  out.push('');

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, `${out.join('\n')}\n`);
  await writeFile(OUT_SCHEMAS, renderSchemas(captures));

  const total = captures.reduce((n, c) => n + c.tools.length, 0);
  process.stdout.write(`Generated ${total} tool input types → ${OUT}\n`);
  process.stdout.write(`Generated ${total} tool schemas → ${OUT_SCHEMAS}\n`);
}

/**
 * The same capture, emitted as data rather than types.
 *
 * Types serve our own call sites; this serves anyone handing Swiggy's tools to
 * an LLM. Descriptions are passed through **verbatim** — they are the server's
 * own contract text, and paraphrasing them is how a client ends up believing
 * something the server does not do.
 */
function renderSchemas(captures: Captured[]): string {
  const out: string[] = [];
  out.push('/**');
  out.push(' * GENERATED FILE — do not edit by hand.');
  out.push(' *');
  out.push(' * The live tool catalogue as data: name, description, and input schema,');
  out.push(" * exactly as `tools/list` returned them. Descriptions are Swiggy's own text,");
  out.push(' * unedited — they document the real contract, including its quirks.');
  out.push(' *');
  out.push(` * Source capture dates: ${captures.map((c) => `${c.domain} ${c.capturedAt}`).join(', ')}`);
  out.push(' */');
  out.push('');
  out.push('export interface SwiggyToolSchema {');
  out.push('  readonly name: string;');
  out.push('  readonly description: string;');
  out.push('  /** JSON Schema, refs already inlined at capture time. */');
  out.push('  readonly inputSchema: Readonly<Record<string, unknown>>;');
  out.push('}');
  out.push('');

  for (const capture of captures) {
    const label = capture.domain.toUpperCase();
    out.push(`export const ${label}_TOOL_SCHEMAS: readonly SwiggyToolSchema[] = ${JSON.stringify(
      capture.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
      null,
      2,
    )};`);
    out.push('');
  }

  out.push('export const TOOL_SCHEMAS_BY_DOMAIN = {');
  out.push('  food: FOOD_TOOL_SCHEMAS,');
  out.push('  instamart: INSTAMART_TOOL_SCHEMAS,');
  out.push('} as const;');
  out.push('');
  out.push('export function toolSchema(');
  out.push("  domain: 'food' | 'instamart',");
  out.push('  name: string,');
  out.push('): SwiggyToolSchema | undefined {');
  out.push('  return TOOL_SCHEMAS_BY_DOMAIN[domain].find((tool) => tool.name === name);');
  out.push('}');
  out.push('');
  return out.join('\n');
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
