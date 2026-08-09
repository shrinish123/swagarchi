#!/usr/bin/env node
/**
 * Raw response dumper — the tool that told us the mock's whole envelope model
 * was wrong.
 *
 * The first conformance run failed with `Unexpected token 'F', "Found 2 sa"...`.
 * This showed why: over MCP, Swiggy puts *prose* in the text block and the real
 * payload in `structuredContent`. The `{success, data}` envelope the docs
 * describe is Swiggy's internal HTTP shape and never reaches an MCP client.
 *
 * Read-only: every call goes through assertReadOnly(). Prints to stdout only —
 * responses contain the user's real addresses, so nothing is written to disk.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { SWIGGY_BASE, isExpired, loadToken } from './oauth.js';
import { assertReadOnly } from './safety.js';

const log = (s = ''): void => {
  process.stdout.write(`${s}\n`);
};

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n   …[${value.length} chars total]`;
}

function asTransport(t: unknown): Parameters<Client['connect']>[0] {
  return t as Parameters<Client['connect']>[0];
}

/** Structure only — key names and types, never values. Safe to read aloud. */
function skeleton(value: unknown, depth = 0): string {
  const pad = '  '.repeat(depth + 1);
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'array(empty)';
    return `array[${value.length}] of ${skeleton(value[0], depth)}`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return `{\n${entries
      .map(([k, v]) => `${pad}${k}: ${skeleton(v, depth + 1)}`)
      .join('\n')}\n${'  '.repeat(depth)}}`;
  }
  return typeof value;
}

async function main(): Promise<void> {
  const token = await loadToken();
  if (!token || isExpired(token)) {
    log('No valid token. Run: pnpm conformance:login');
    process.exitCode = 1;
    return;
  }

  const domain = (process.argv[2] ?? 'food') as 'food' | 'instamart';
  const path = domain === 'food' ? '/food' : '/im';
  const showValues = process.argv.includes('--values');

  const transport = new StreamableHTTPClientTransport(new URL(`${SWIGGY_BASE}${path}`), {
    requestInit: { headers: { Authorization: `${token.tokenType} ${token.accessToken}` } },
  });
  const client = new Client({ name: 'bawarchi-inspect', version: '0.1.0' });
  await client.connect(asTransport(transport));

  const { tools } = await client.listTools();
  log(`\n### ${domain}: ${tools.length} tools live\n`);
  for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    const props = Object.keys(schema.properties ?? {});
    const required = schema.required ?? [];
    log(
      `  ${tool.name.padEnd(26)} required=[${required.join(', ')}]` +
        `  optional=[${props.filter((p) => !required.includes(p)).join(', ')}]`,
    );
  }

  const call = async (
    tool: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult | undefined> => {
    assertReadOnly(tool);
    try {
      return (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    } catch (err) {
      log(`\n━━━ ${tool} — THREW`);
      log(`   ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  const show = (tool: string, result: CallToolResult | undefined): unknown => {
    if (!result) return undefined;
    log('');
    log(`━━━ ${tool} ${'━'.repeat(Math.max(0, 56 - tool.length))}`);
    log(`  isError=${String(result.isError ?? false)}  structuredContent=${result.structuredContent === undefined ? 'ABSENT' : 'PRESENT'}`);

    const first = result.content?.[0];
    if (first?.type === 'text') {
      let parsesAsJson = true;
      try {
        JSON.parse(first.text);
      } catch {
        parsesAsJson = false;
      }
      log(`  text block parses as JSON: ${parsesAsJson ? 'YES' : 'NO (prose)'}`);
      log(`  text: ${truncate(first.text, 320).split('\n').join('\n        ')}`);
    }

    if (result.structuredContent !== undefined) {
      log('  structuredContent SHAPE:');
      log(
        `    ${skeleton(result.structuredContent)
          .split('\n')
          .join('\n    ')}`,
      );
      if (showValues) {
        log('  structuredContent VALUES:');
        log(`    ${truncate(JSON.stringify(result.structuredContent, null, 2), 3000).split('\n').join('\n    ')}`);
      }
    }
    return result.structuredContent;
  };

  // ─── chained read-only sweep, using the account's real ids ───
  if (domain === 'food') {
    const addresses = show('get_addresses', await call('get_addresses', {}));
    const addressId = (addresses as { addresses?: Array<{ id?: string }> } | undefined)
      ?.addresses?.[0]?.id;
    log(`\n>>> using addressId = ${addressId ?? 'NONE'}\n`);
    if (addressId === undefined) return;

    const search = show(
      'search_restaurants',
      await call('search_restaurants', { addressId, query: 'biryani' }),
    );
    const restaurantId = extractFirstId(search, ['restaurants', 'results']);
    log(`\n>>> using restaurantId = ${restaurantId ?? 'NONE'}\n`);

    if (restaurantId !== undefined) {
      show('get_restaurant_menu', await call('get_restaurant_menu', { addressId, restaurantId }));
      show(
        'fetch_food_coupons',
        await call('fetch_food_coupons', { addressId, restaurantId }),
      );
    }
    show('search_menu', await call('search_menu', { addressId, query: 'biryani' }));
    show('get_food_cart', await call('get_food_cart', { addressId }));
    show('get_food_orders', await call('get_food_orders', { addressId }));
    show('get_payment_options', await call('get_payment_options', { addressId }));
  } else {
    const addresses = show('get_addresses', await call('get_addresses', {}));
    const addressId = (addresses as { addresses?: Array<{ id?: string }> } | undefined)
      ?.addresses?.[0]?.id;
    log(`\n>>> using addressId = ${addressId ?? 'NONE'}\n`);
    if (addressId !== undefined) {
      show('search_products', await call('search_products', { addressId, query: 'milk' }));
      show('your_go_to_items', await call('your_go_to_items', { addressId }));
    }
    show('get_cart', await call('get_cart', {}));
    show('get_orders', await call('get_orders', {}));
  }

  await client.close();
  log('');
}

function extractFirstId(payload: unknown, keys: string[]): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const list = record[key];
    if (Array.isArray(list) && list.length > 0) {
      const first = list[0] as Record<string, unknown> | undefined;
      for (const idKey of ['id', 'restaurantId', 'resId']) {
        const value = first?.[idKey];
        if (typeof value === 'string') return value;
        if (typeof value === 'number') return String(value);
      }
    }
  }
  return undefined;
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
