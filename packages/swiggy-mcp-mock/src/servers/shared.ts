import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { SwiggyEnvelope } from '../envelope.js';
import { fail } from '../envelope.js';
import type { FaultDecision, FaultEngine } from '../faults/engine.js';
import { FAULTS, FAULT_MESSAGES } from '../faults/catalog.js';
import type { PaymentStatus } from '../types.js';
import type { World } from '../world/world.js';
import { deliveryFor } from '../delivery.js';
import type { DeliveryMode, FailureMode } from '../delivery.js';

/**
 * Envelope delivery override.
 *
 * The default, `'faithful'`, reproduces what production actually does: the mode
 * is chosen **per tool** from the table in `delivery.ts`, because Swiggy is not
 * consistent — most tools return prose + `structuredContent`, while three
 * Instamart tools ship the documented JSON envelope in the text block instead.
 *
 * The forced modes exist only so a test can pin one branch of a normalizer.
 * ADR 0002 originally defaulted to `'text'`; ADR 0005 reversed that after
 * measuring the live server, where text-block JSON turned out to be the rare case.
 */
export type EnvelopeDelivery = 'faithful' | 'text' | 'structured' | 'both';

export interface ServerContext {
  world: World;
  faults: FaultEngine;
  envelopeDelivery: EnvelopeDelivery;
  /** Which server this context serves — selects the delivery table. */
  domain: 'food' | 'instamart';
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

/**
 * Render an internal envelope the way the real server renders that tool.
 *
 * Handlers always author a `SwiggyEnvelope`; this decides what goes on the wire.
 * In `'structured'` mode the envelope is unwrapped — the text block carries only
 * the human-readable message and `structuredContent` carries `data` bare, with
 * no `success` key anywhere. That unwrapping is the whole correction from ADR 0005.
 */
export function toResult(ctx: ServerContext, tool: string, envelope: SwiggyEnvelope): CallToolResult {
  // Delivery is chosen per server AND per outcome — see `delivery.ts` for the
  // 2026-08-16 measurement. Four shapes, not two.
  const delivery = deliveryFor(ctx.domain, tool);

  const successMode: DeliveryMode =
    ctx.envelopeDelivery === 'faithful'
      ? delivery.success
      : ctx.envelopeDelivery === 'text'
        ? 'envelope'
        : ctx.envelopeDelivery === 'both'
          ? 'both'
          : 'structured';

  const failureMode: FailureMode =
    ctx.envelopeDelivery === 'faithful'
      ? delivery.failure
      : ctx.envelopeDelivery === 'text' || ctx.envelopeDelivery === 'both'
        ? 'envelopeBoth'
        : 'toolError';

  // ── failure ───────────────────────────────────────────────────────────────
  if (!envelope.success) {
    const reportId = mintReportId(ctx);
    // The two servers word their hint differently — Instamart offers the
    // in-band `report_error` tool, Food gives an email address. Measured.
    const instamartHint =
      'Something went wrong. If this persists, quote report ID: ' +
      `${reportId} when contacting support, or ask me to "report this error" ` +
      'for a detailed report.';
    const foodHint =
      `Something went wrong. If this persists, quote report ID: ${reportId} ` +
      'when contacting support at mcp-support@swiggy.in.';

    if (failureMode === 'envelopeBoth') {
      // Instamart: the envelope pretty-printed in the text block, and the SAME
      // envelope repeated in structuredContent — present and non-empty, with
      // `success: false` inside it. This is the sharpest counter-example to
      // "structuredContent exists ⇒ success" that production offers.
      const body = { ...envelope, reportId, reportHint: instamartHint };
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
        structuredContent: body,
      };
    }

    // Food: isError, structuredContent present but EMPTY, Report ID prose.
    return {
      isError: true,
      structuredContent: {},
      content: [
        {
          type: 'text',
          text: `${envelope.error.message}\nReport ID: ${reportId}\n${foodHint}`,
        },
      ],
    };
  }

  // ── success ───────────────────────────────────────────────────────────────
  // Production returns `data` unwrapped in structuredContent. A scalar or array
  // payload cannot be structuredContent (the spec requires an object), which is
  // itself why real list responses are keyed — `{addresses: [...]}`, never a
  // bare array.
  const data = envelope.data;
  const unwrapped: Record<string, unknown> =
    typeof data === 'object' && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { result: data };

  if (successMode === 'envelope') {
    return { content: [{ type: 'text', text: JSON.stringify(envelope) }] };
  }

  if (successMode === 'both') {
    // Instamart: envelope in the text block AND the unwrapped payload in
    // structuredContent. Note the two carry *different* shapes — the text is
    // wrapped, structuredContent is not.
    return {
      content: [{ type: 'text', text: JSON.stringify(envelope, null, 2) }],
      structuredContent: unwrapped,
    };
  }

  // Food: prose for the model, payload in structuredContent.
  return {
    content: [{ type: 'text', text: envelope.message ?? 'Done.' }],
    structuredContent: unwrapped,
  };
}

/** Matches production's `ERR-XXXXXXXX-XXXX` diagnostic id format. */
function mintReportId(ctx: ServerContext): string {
  const block = (n: number): string =>
    Array.from({ length: n }, () => {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
      return alphabet[ctx.world.rng.int(0, alphabet.length - 1)];
    }).join('');
  return `ERR-${block(8)}-${block(4)}`;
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
          return toResult(ctx, tool, domainFaultEnvelope(decision.kind));
        }
      }

      const envelope = await handler();
      if (!envelope.success) status = 'error';
      return toResult(ctx, tool, envelope);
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
