import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { SwiggyErrorCode } from './classify.js';

/**
 * One result type for every Swiggy tool call, whatever shape the server used.
 *
 * Swiggy's own docs describe a uniform `{success, data, message}` envelope.
 * Measured against production, that envelope reaches an MCP client for only
 * three tools; everything else arrives as prose plus `structuredContent`, and
 * failures arrive a third way again. `SwiggyResult` is the single shape a
 * caller sees regardless.
 */
export type SwiggyResult<T> = SwiggyOk<T> | SwiggyFail;

export interface SwiggyOk<T> {
  ok: true;
  data: T;
  /** Human-readable text from the server. Always populated. */
  message: string;
  /** Which delivery mode this response actually used. */
  source: DeliverySource;
  /** The untouched MCP result, for debugging and for fields we don't model. */
  raw: CallToolResult;
}

export interface SwiggyFail {
  ok: false;
  error: SwiggyError;
  source: DeliverySource;
  raw: CallToolResult;
}

/**
 * Where the payload came from. Exposed because it is genuinely load-bearing:
 * a caller debugging a parse problem needs to know which branch ran.
 */
export type DeliverySource =
  | 'structuredContent'
  | 'jsonEnvelope'
  | 'prose'
  | 'toolError'
  | 'transport';

export interface SwiggyError {
  /**
   * Our classification. Swiggy ships no `error.code` yet, so this is derived
   * from the message text — see `classify.ts`.
   */
  code: SwiggyErrorCode;
  /**
   * The actual first line of Swiggy's message, with the boilerplate stripped.
   * Production appends a "Report ID" line and a generic "Something went wrong"
   * line to every failure; those are noise for a caller and are removed here
   * but preserved on `reportId` and `raw`.
   */
  message: string;
  /** Swiggy's diagnostic id, when present. Quote it in support tickets. */
  reportId: string | undefined;
  /** True when retrying the identical call could plausibly succeed. */
  retriable: boolean;
  /** HTTP status, when the failure came from the transport layer. */
  httpStatus: number | undefined;
}

export function isOk<T>(result: SwiggyResult<T>): result is SwiggyOk<T> {
  return result.ok;
}

/** Throw on failure. For call sites where a failure is genuinely exceptional. */
export function unwrap<T>(result: SwiggyResult<T>): T {
  if (result.ok) return result.data;
  throw new SwiggyCallError(result.error);
}

export class SwiggyCallError extends Error {
  readonly code: SwiggyErrorCode;
  readonly reportId: string | undefined;
  readonly retriable: boolean;

  constructor(error: SwiggyError) {
    super(error.message);
    this.name = 'SwiggyCallError';
    this.code = error.code;
    this.reportId = error.reportId;
    this.retriable = error.retriable;
  }
}
