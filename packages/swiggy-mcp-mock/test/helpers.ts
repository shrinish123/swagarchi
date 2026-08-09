import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMock } from '../src/index.js';
import type { MockDomain, MockOptions, MockSwiggy } from '../src/index.js';

/**
 * Reading a Swiggy MCP response is not one operation — production uses two
 * different delivery modes, sometimes within the same server (ADR 0005). This
 * reader implements the three-step rule a real client needs, and is the
 * prototype for `swiggy-kit`'s normalizer:
 *
 *   1. `structuredContent` present → that IS the payload (no envelope wrapper)
 *   2. else the text block parses as JSON → unwrap `{success, data, message}`
 *   3. else the text is prose → treat as a message-only result
 */
export interface ReadResult {
  success: boolean;
  data: unknown;
  message: string;
  raw: CallToolResult;
}

export interface Harness {
  mock: MockSwiggy;
  client: Client;
  /** Normalized read. Throws ToolCallError on a transport-class failure. */
  call: (tool: string, args?: Record<string, unknown>) => Promise<ReadResult>;
  /** Raw MCP result, for asserting on delivery mode itself. */
  raw: (tool: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  close: () => Promise<void>;
}

export class ToolCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolCallError';
  }
}

export function readResponse(result: CallToolResult): ReadResult {
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : '';

  if (result.isError === true) {
    throw new ToolCallError(text || JSON.stringify(result));
  }

  // 1. structuredContent wins when present. Production does not wrap it.
  if (result.structuredContent !== undefined) {
    return { success: true, data: result.structuredContent, message: text, raw: result };
  }

  // 2. A JSON text block carries the documented envelope.
  try {
    const parsed = JSON.parse(text) as {
      success?: boolean;
      data?: unknown;
      message?: string;
      error?: { message?: string };
    };
    if (typeof parsed === 'object' && parsed !== null && 'success' in parsed) {
      return {
        success: parsed.success === true,
        data: parsed.data,
        message: parsed.message ?? parsed.error?.message ?? '',
        raw: result,
      };
    }
  } catch {
    /* falls through to prose */
  }

  // 3. Prose with no structured payload — the mock's rendering of a failure.
  return { success: false, data: undefined, message: text, raw: result };
}

export async function harness(domain: MockDomain, options: MockOptions = {}): Promise<Harness> {
  const mock = createMock({ seed: 'test-seed', ...options });
  const server = mock.server(domain);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const raw = async (tool: string, args: Record<string, unknown> = {}): Promise<CallToolResult> =>
    (await client.callTool({ name: tool, arguments: args })) as CallToolResult;

  return {
    mock,
    client,
    call: async (tool, args = {}) => readResponse(await raw(tool, args)),
    raw,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Narrow to a successful read, failing loudly with the server's message. */
export function expectOk<T = Record<string, unknown>>(result: ReadResult): T {
  if (!result.success) {
    throw new Error(`Expected success, got failure: ${result.message}`);
  }
  return result.data as T;
}

export function expectFail(result: ReadResult): string {
  if (result.success) {
    throw new Error(`Expected failure, got success: ${JSON.stringify(result.data)}`);
  }
  return result.message;
}

export const HOME_ADDRESS_ID = 'addr_01HXYZHOME';
export const FARM_ADDRESS_ID = 'addr_01HXYZFARM';
export const MEGHANA_ID = 'rest_42';
export const CHICKEN_BIRYANI_ID = 'item_101';
