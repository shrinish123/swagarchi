import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { classify, parseErrorText } from './classify.js';
import type { DeliverySource, SwiggyResult } from './result.js';

/**
 * The one function every Swiggy response goes through.
 *
 * Reading a Swiggy MCP response is not one operation. Measured against
 * production on 2026-08-09, the same protocol carries payloads three ways —
 * and two of them appear within a single server:
 *
 *   1. **prose + `structuredContent`** — most Food and Instamart reads. The
 *      text block is written for the LLM; the payload is `structuredContent`,
 *      NOT wrapped in the documented `{success, data}` envelope.
 *   2. **JSON envelope in the text block** — Instamart `search_products`,
 *      `your_go_to_items`, `get_cart`. No `structuredContent` at all.
 *   3. **failure** — `isError: true`, `structuredContent: {}` (present but
 *      EMPTY), and multi-line prose carrying a Report ID.
 *
 * Case 3 is why "structuredContent present ⇒ success" is wrong, and why the
 * emptiness check below is load-bearing rather than defensive noise.
 */

/** A payload with no keys carries no information — production's failure marker. */
function isEmptyObject(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}

interface EnvelopeLike {
  success?: unknown;
  data?: unknown;
  message?: string;
  error?: { message?: string } | string;
  hint?: string;
  /**
   * Instamart puts the diagnostic id here, as a top-level envelope field —
   * not inside the message prose the way Food does. Measured 2026-08-16.
   */
  reportId?: unknown;
}

function parseEnvelope(text: string): EnvelopeLike | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && 'success' in parsed) {
      return parsed;
    }
  } catch {
    /* not JSON — prose */
  }
  return undefined;
}

function firstText(result: CallToolResult): string {
  const first = result.content?.[0];
  return first && first.type === 'text' ? first.text : '';
}

export interface NormalizeOptions {
  /**
   * HTTP status, when the caller has it. Beats message text for classification
   * — a 429 must be honoured whatever the body says.
   */
  httpStatus?: number | undefined;
}

/** Normalize any MCP tool result into a `SwiggyResult`. */
export function normalize<T = unknown>(
  result: CallToolResult,
  options: NormalizeOptions = {},
): SwiggyResult<T> {
  const text = firstText(result);
  const { httpStatus } = options;

  // ── 1. Explicit failure ──
  // Production sets isError AND ships an empty structuredContent, so this must
  // be checked before any payload extraction.
  if (result.isError === true) {
    // …but on the envelope-mode tools the text block is still JSON, and the
    // real message is inside it. Reading the raw JSON as the error message
    // would hand the caller a wall of braces and classify as UNKNOWN.
    const failedEnvelope = parseEnvelope(text);
    if (failedEnvelope !== undefined) {
      const inner =
        typeof failedEnvelope.error === 'string'
          ? failedEnvelope.error
          : (failedEnvelope.error?.message ?? failedEnvelope.message ?? text);
      // The diagnostic id is a top-level envelope field here rather than being
      // embedded in the prose, so `parseErrorText` never sees it. Swiggy
      // support traces by this id and our observability line logs it — losing
      // it on one server's failures is a quiet, permanent gap in a ticket.
      const envelopeReportId =
        typeof failedEnvelope.reportId === 'string' ? failedEnvelope.reportId : undefined;
      return failFrom(inner, 'jsonEnvelope', result, httpStatus, envelopeReportId);
    }
    return failFrom(text, 'toolError', result, httpStatus);
  }

  // ── 2. structuredContent, when it actually carries something ──
  if (result.structuredContent !== undefined && !isEmptyObject(result.structuredContent)) {
    return {
      ok: true,
      data: result.structuredContent as T,
      message: text,
      source: 'structuredContent',
      raw: result,
    };
  }

  // ── 3. The documented envelope, in the text block ──
  const envelope = parseEnvelope(text);
  if (envelope !== undefined) {
    if (envelope.success === true) {
      return {
        ok: true,
        data: envelope.data as T,
        message: envelope.message ?? '',
        source: 'jsonEnvelope',
        raw: result,
      };
    }
    const errorMessage =
      typeof envelope.error === 'string'
        ? envelope.error
        : (envelope.error?.message ?? envelope.message ?? 'Unknown failure');
    return failFrom(errorMessage, 'jsonEnvelope', result, httpStatus);
  }

  // ── 4. An empty structuredContent with no error flag ──
  // `fetch_food_coupons` really does return `{}` when there are no coupons —
  // a legitimate empty success, not a failure.
  if (isEmptyObject(result.structuredContent)) {
    return {
      ok: true,
      data: result.structuredContent as T,
      message: text,
      source: 'structuredContent',
      raw: result,
    };
  }

  // ── 5. Prose with no payload ──
  // Nothing to hand back. Treat as failure so a caller cannot silently proceed
  // on undefined, but keep the text — it is all the server gave us.
  return failFrom(text || 'Empty response', 'prose', result, httpStatus);
}

function failFrom(
  text: string,
  source: DeliverySource,
  raw: CallToolResult,
  httpStatus: number | undefined,
  /** Overrides the id parsed from the prose, for envelopes that carry it. */
  reportIdOverride?: string,
): SwiggyResult<never> {
  const { message, reportId } = parseErrorText(text);
  const { code, retriable } = classify(message, httpStatus);
  return {
    ok: false,
    error: { code, message, reportId: reportIdOverride ?? reportId, retriable, httpStatus },
    source,
    raw,
  };
}

/**
 * Normalize a thrown transport-level failure — a 401, a 429, a dropped socket.
 * These never produce a `CallToolResult`, so they need their own entry point.
 */
export function normalizeThrown(error: unknown, httpStatus?: number): SwiggyResult<never> {
  const raw = error instanceof Error ? error.message : String(error);
  const { message, reportId } = parseErrorText(raw);

  // MCP wraps errors as "MCP error -32001: <message>"; the code is meaningful.
  const rpc = /^MCP error (-?\d+):\s*(.*)$/s.exec(message);
  const inferredStatus =
    httpStatus ?? (rpc?.[1] === '-32001' ? 401 : rpc?.[1] === '-32603' ? 500 : undefined);
  const cleaned = rpc?.[2] ?? message;

  const { code, retriable } = classify(cleaned, inferredStatus);
  return {
    ok: false,
    error: { code, message: cleaned, reportId, retriable, httpStatus: inferredStatus },
    source: 'transport',
    raw: { content: [{ type: 'text', text: raw }], isError: true },
  };
}
