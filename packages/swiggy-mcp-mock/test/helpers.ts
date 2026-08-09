import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMock } from '../src/index.js';
import type { MockDomain, MockOptions, MockSwiggy } from '../src/index.js';
import type { SwiggyEnvelope } from '../src/envelope.js';

export interface Harness {
  mock: MockSwiggy;
  client: Client;
  /** Call a tool and get the parsed Swiggy envelope out of the text block. */
  call: (tool: string, args?: Record<string, unknown>) => Promise<SwiggyEnvelope>;
  /** Raw MCP result, for asserting on content shape rather than the envelope. */
  raw: (tool: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  close: () => Promise<void>;
}

/**
 * Wires a real MCP client to the mock over an in-memory transport. Tests go
 * through the actual protocol — asserting against the tool functions directly
 * would skip the serialization layer where envelope bugs live.
 */
export async function harness(
  domain: MockDomain,
  options: MockOptions = {},
): Promise<Harness> {
  const mock = createMock({ seed: 'test-seed', ...options });
  const server = mock.server(domain);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const raw = async (tool: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
    (await client.callTool({ name: tool, arguments: args })) as CallToolResult;

  const call = async (
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<SwiggyEnvelope> => {
    const result = await raw(tool, args);
    // Transport-class faults (401 / 429 / 5xx) are raised by the handler and
    // the SDK surfaces them as isError results rather than as JSON envelopes.
    // Convert to a typed throw so a test can assert on the real message
    // instead of on an incidental JSON.parse failure.
    if (result.isError === true) {
      throw new ToolCallError(errorText(result));
    }
    return parseEnvelope(result);
  };

  return {
    mock,
    client,
    call,
    raw,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/**
 * A transport-class failure — the in-process equivalent of a non-2xx HTTP
 * response. Distinct from a `success: false` envelope, which is a 200.
 */
export class ToolCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolCallError';
  }
}

function errorText(result: CallToolResult): string {
  const first = result.content?.[0];
  return first && first.type === 'text' ? first.text : JSON.stringify(result);
}

export function parseEnvelope(result: CallToolResult): SwiggyEnvelope {
  const first = result.content?.[0];
  if (!first || first.type !== 'text') {
    throw new Error(`Expected a text content block, got ${JSON.stringify(result.content)}`);
  }
  return JSON.parse(first.text) as SwiggyEnvelope;
}

/** Narrow to the success branch, failing loudly with the server's message. */
export function expectOk<T = Record<string, unknown>>(envelope: SwiggyEnvelope): T {
  if (!envelope.success) {
    throw new Error(`Expected success, got failure: ${envelope.error.message}`);
  }
  return envelope.data as T;
}

export function expectFail(envelope: SwiggyEnvelope): string {
  if (envelope.success) {
    throw new Error(`Expected failure, got success: ${JSON.stringify(envelope.data)}`);
  }
  return envelope.error.message;
}

export const HOME_ADDRESS_ID = 'addr_01HXYZHOME';
export const FARM_ADDRESS_ID = 'addr_01HXYZFARM';
export const MEGHANA_ID = 'rest_42';
export const CHICKEN_BIRYANI_ID = 'item_101';
