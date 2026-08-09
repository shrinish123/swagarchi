import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createMock, startMockServer } from '../src/index.js';
import type { MockServerHandle } from '../src/index.js';
import { HOME_ADDRESS_ID, readResponse } from './helpers.js';

/**
 * The SDK's client transport types `sessionId` as `string | undefined` while
 * the `Transport` interface declares `sessionId?: string`. Under
 * exactOptionalPropertyTypes those are incompatible — an SDK typing gap, not a
 * real mismatch. Narrowed here rather than relaxing the flag.
 */
function httpTransport(url: string): Parameters<Client['connect']>[0] {
  return new StreamableHTTPClientTransport(new URL(url)) as unknown as Parameters<
    Client['connect']
  >[0];
}

let handle: MockServerHandle | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  await handle?.close();
  client = undefined;
  handle = undefined;
});

describe('HTTP host — routing', () => {
  it('serves Food on /food and Instamart on /im, matching Swiggy paths', async () => {
    const mock = createMock({ seed: 'http' });
    handle = await startMockServer({ mock });
    expect(handle.endpoint('food')).toMatch(/\/food$/);
    expect(handle.endpoint('instamart')).toMatch(/\/im$/);

    client = new Client({ name: 'http-test', version: '0.0.0' });
    await client.connect(httpTransport(handle.endpoint('food')));

    const result = (await client.callTool({
      name: 'get_addresses',
      arguments: {},
    })) as CallToolResult;
    const read = readResponse(result);
    expect(read.success).toBe(true);
    expect(read.data).toHaveProperty('addresses');
  });

  it('404s an unknown path with the standard failure envelope', async () => {
    const mock = createMock({ seed: 'http' });
    handle = await startMockServer({ mock });

    const res = await fetch(`${handle.url}/dineout`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { success: boolean; error: { message: string } };
    expect(body.success).toBe(false);
    expect(body.error.message).toContain('Unknown endpoint');
  });
});

describe('HTTP host — rate limiting', () => {
  it('sets X-RateLimit-* headers on every response', async () => {
    const mock = createMock({ seed: 'rl' });
    handle = await startMockServer({ mock });

    const res = await fetch(handle.endpoint('food'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

    expect(res.headers.get('X-RateLimit-Limit')).toBe('70');
    expect(res.headers.get('X-RateLimit-Remaining')).not.toBeNull();
    expect(res.headers.get('X-RateLimit-Reset')).not.toBeNull();
  });

  it('returns 429 with Retry-After once the burst ceiling is crossed', async () => {
    const mock = createMock({ seed: 'rl' });
    handle = await startMockServer({ mock });

    const fire = (): Promise<Response> =>
      fetch(handle!.endpoint('food'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer burst-user',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });

    // Burst ceiling is (70/6)*2 ≈ 23 within a 10s window.
    let throttled: Response | undefined;
    for (let i = 0; i < 40; i++) {
      const res = await fire();
      if (res.status === 429) {
        throttled = res;
        break;
      }
      await res.arrayBuffer();
    }

    expect(throttled).toBeDefined();
    expect(throttled?.status).toBe(429);
    const retryAfter = throttled?.headers.get('Retry-After');
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThan(0);

    const body = (await throttled!.json()) as { success: boolean; error: { message: string } };
    expect(body.success).toBe(false);
    expect(body.error.message).toContain('Too many requests');
  });

  it('can be disabled for tests that are not about throttling', async () => {
    const mock = createMock({ seed: 'rl' });
    handle = await startMockServer({ mock, rateLimits: false });

    for (let i = 0; i < 40; i++) {
      const res = await fetch(handle.endpoint('food'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(res.status).not.toBe(429);
      await res.arrayBuffer();
    }
  });
});

describe('HTTP host — control plane', () => {
  it('arms and clears a scenario over HTTP', async () => {
    const mock = createMock({ seed: 'ctl' });
    handle = await startMockServer({ mock, rateLimits: false });

    const armed = await fetch(`${handle.url}/_mock/scenario`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'rate-limited' }),
    });
    expect(armed.status).toBe(200);
    expect(mock.activeScenario).toBe('rate-limited');

    const cleared = await fetch(`${handle.url}/_mock/scenario`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear: true }),
    });
    expect(cleared.status).toBe(200);
    expect(mock.activeScenario).toBeUndefined();
  });

  it('rejects an unknown scenario name with the list of valid ones', async () => {
    const mock = createMock({ seed: 'ctl' });
    handle = await startMockServer({ mock, rateLimits: false });

    const res = await fetch(`${handle.url}/_mock/scenario`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario: 'not-a-real-scenario' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('Known scenarios');
  });

  it('reports current cart state for debugging', async () => {
    const mock = createMock({ seed: 'ctl' });
    handle = await startMockServer({ mock, rateLimits: false });

    client = new Client({ name: 'state-test', version: '0.0.0' });
    await client.connect(httpTransport(handle.endpoint('food')));
    await client.callTool({
      name: 'update_food_cart',
      arguments: {
        restaurantId: 'rest_42',
        addressId: HOME_ADDRESS_ID,
        cartItems: [{ menu_item_id: 'item_101', quantity: 2 }],
      },
    });

    const res = await fetch(`${handle.url}/_mock/state`);
    const body = (await res.json()) as { foodCartLines: number };
    expect(body.foodCartLines).toBe(1);
  });
});
