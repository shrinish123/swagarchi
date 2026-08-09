import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { SwiggyEnvelope } from '../envelope.js';
import { fail } from '../envelope.js';
import type { FaultDecision, FaultEngine } from '../faults/engine.js';
import { FAULTS, FAULT_MESSAGES } from '../faults/catalog.js';
import type { PaymentStatus } from '../types.js';
import type { World } from '../world/world.js';

/**
 * How the envelope reaches the client.
 *
 * `text` is the default and the faithful one: real MCP servers put the JSON in
 * a text content block. Testing against `structured` would let a client get
 * away with never parsing the text block, and it would then break against the
 * live server — so convenience is opt-in, never the default.
 */
export type EnvelopeDelivery = 'text' | 'structured' | 'both';

export interface ServerContext {
  world: World;
  faults: FaultEngine;
  envelopeDelivery: EnvelopeDelivery;
  /** Swiggy tags every call with a session id; support traces by it. */
  sessionId: string;
  /**
   * Scripted outcome for the next UPI payment. Payment is the one flow a test
   * cannot drive from the outside — there is no real UPI app to tap — so the
   * outcome is configured rather than injected as a fault.
   */
  paymentOutcome: Exclude<PaymentStatus, 'pending'>;
  /**
   * How long after place-order the outcome becomes visible. Anything above 0
   * makes `check_payment_status` read `pending` first, which is what forces a
   * client to actually implement the capped poll.
   */
  paymentResolveAfterMs: number;
  /** Called for every tool invocation — the mock's own observability hook. */
  onToolCall?: (event: ToolCallEvent) => void;
}

export interface ToolCallEvent {
  tool: string;
  sessionId: string;
  durationMs: number;
  status: 'ok' | 'error';
  faultInjected?: string;
}

/** Wrap an envelope into an MCP tool result. */
export function toResult(ctx: ServerContext, envelope: SwiggyEnvelope): CallToolResult {
  const result: CallToolResult = { content: [] };

  if (ctx.envelopeDelivery === 'text' || ctx.envelopeDelivery === 'both') {
    result.content = [{ type: 'text', text: JSON.stringify(envelope) }];
  }
  if (ctx.envelopeDelivery === 'structured' || ctx.envelopeDelivery === 'both') {
    result.structuredContent = envelope as unknown as Record<string, unknown>;
  }

  // A domain failure is NOT an MCP protocol error — it's a 200 with
  // success:false. Only transport-class faults raise McpError. Marking domain
  // failures as isError would hide the distinction the docs draw.
  return result;
}

/**
 * Faults that must surface at the transport layer rather than in the envelope.
 * A client's HTTP-status branch only gets exercised if these really throw.
 */
export function raiseTransportFault(decision: FaultDecision): never {
  const message = FAULT_MESSAGES[decision.kind];
  switch (decision.kind) {
    case FAULTS.UNAUTHENTICATED:
      // JSON-RPC -32001, as the docs specify for unauthenticated/expired sessions.
      throw new McpError(-32001, message);
    case FAULTS.RATE_LIMITED:
      throw new RateLimitError(message, decision.retryAfterSeconds);
    case FAULTS.UPSTREAM_TIMEOUT:
      throw new UpstreamError(message, 504);
    case FAULTS.UPSTREAM_ERROR:
      throw new UpstreamError(message, 502);
    case FAULTS.INTERNAL_ERROR:
      throw new McpError(ErrorCode.InternalError, message);
    case FAULTS.ORDER_5XX_BUT_PLACED:
    case FAULTS.ORDER_5XX_NOT_PLACED:
      throw new UpstreamError(message, 503);
    default:
      throw new Error(`raiseTransportFault called with non-transport fault ${decision.kind}`);
  }
}

/** Carries the HTTP status so the host can set it on the response. */
export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

export class RateLimitError extends Error {
  readonly status = 429;
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
    this.name = 'RateLimitError';
  }
}

export function isTransportFault(kind: FaultDecision['kind']): boolean {
  return (
    kind === FAULTS.UNAUTHENTICATED ||
    kind === FAULTS.RATE_LIMITED ||
    kind === FAULTS.UPSTREAM_TIMEOUT ||
    kind === FAULTS.UPSTREAM_ERROR ||
    kind === FAULTS.INTERNAL_ERROR
  );
}

/** Domain faults answer with a 200 + success:false envelope. */
export function domainFaultEnvelope(kind: FaultDecision['kind']): SwiggyEnvelope {
  return fail(FAULT_MESSAGES[kind]);
}

export async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wraps a tool handler with fault consultation, latency injection and the
 * call log. Every tool on every server goes through here so no tool can
 * accidentally become un-faultable.
 */
export function guard(
  ctx: ServerContext,
  tool: string,
  handler: () => Promise<SwiggyEnvelope> | SwiggyEnvelope,
  opts: { targetId?: string } = {},
): () => Promise<CallToolResult> {
  return async (): Promise<CallToolResult> => {
    const startedAt = Date.now();
    let status: 'ok' | 'error' = 'ok';
    let faultInjected: string | undefined;

    try {
      const decision = ctx.faults.consult(tool, opts.targetId);

      if (decision) {
        faultInjected = decision.kind;

        if (decision.kind === FAULTS.SLOW_RESPONSE) {
          await sleep(decision.delayMs);
          // A slow response is still a real response — fall through.
        } else if (isTransportFault(decision.kind)) {
          status = 'error';
          raiseTransportFault(decision);
        } else if (
          decision.kind === FAULTS.ORDER_5XX_BUT_PLACED ||
          decision.kind === FAULTS.ORDER_5XX_NOT_PLACED
        ) {
          // ORDER_5XX_BUT_PLACED must run the handler first so the order really
          // lands, then fail the response. That gap is the whole trap.
          if (decision.kind === FAULTS.ORDER_5XX_BUT_PLACED) {
            await handler();
          }
          status = 'error';
          raiseTransportFault(decision);
        } else {
          status = 'error';
          return toResult(ctx, domainFaultEnvelope(decision.kind));
        }
      }

      const envelope = await handler();
      if (!envelope.success) status = 'error';
      return toResult(ctx, envelope);
    } catch (err) {
      status = 'error';
      throw err;
    } finally {
      ctx.onToolCall?.({
        tool,
        sessionId: ctx.sessionId,
        durationMs: Date.now() - startedAt,
        status,
        ...(faultInjected === undefined ? {} : { faultInjected }),
      });
    }
  };
}

/** Shared UPI payment-method catalogue, as `get_payment_options` returns it. */
export const UPI_MOBILE_METHODS = [
  { id: 'com.google.android.apps.nbu.paisa.user', label: 'Google Pay' },
  { id: 'com.phonepe.app', label: 'PhonePe' },
  { id: 'net.one97.paytm', label: 'Paytm' },
] as const;

export const UPI_DESKTOP_METHODS = [{ id: 'PayWithQR', label: 'Scan QR to pay' }] as const;

export const COD_METHOD = { paymentMethod: 'Cash', label: 'Cash on Delivery' } as const;
