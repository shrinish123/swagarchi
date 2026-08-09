/**
 * Faithful reproduction of Swiggy MCP's response envelopes.
 *
 * The documented contract (docs/reference/errors.md) is uniform:
 *
 *   success: { success: true,  data: {...}, message?: string }
 *   failure: { success: false, error: { message, reportLink?, reportHint? } }
 *
 * ...but several tools deviate in ways a client MUST handle, and reproducing
 * those deviations is the entire point of this package. The deviations we model
 * are enumerated in `EnvelopeQuirk` below; each one is sourced to a doc page.
 */

export interface SwiggyErrorBody {
  message: string;
  reportLink?: string;
  reportHint?: string;
}

export interface SwiggySuccessEnvelope<T = unknown> {
  success: true;
  data: T;
  message?: string;
  /** Reserved for v1.1 deprecation signalling; see `_meta.swiggy.deprecation`. */
  _meta?: Record<string, unknown>;
}

export interface SwiggyFailureEnvelope {
  success: false;
  error: SwiggyErrorBody;
  /** `place_food_order` / `checkout` attach a top-level `hint` on UPI failure. */
  hint?: string;
  /**
   * `place_food_order` Cash-failure attaches `data` *alongside* `error` —
   * carrying `recentOrders` so a caller can detect a duplicate that succeeded.
   */
  data?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export type SwiggyEnvelope<T = unknown> = SwiggySuccessEnvelope<T> | SwiggyFailureEnvelope;

/**
 * The envelope deviations this mock reproduces. Each is a real trap: a client
 * that assumes the uniform contract breaks on it.
 */
export const ENVELOPE_QUIRKS = {
  /**
   * `check_payment_status` returns `success: true` for a *failed payment* — a
   * terminal payment failure is still a successful status read. Outcome lives
   * on `data.status`, never on top-level `success`.
   * Source: docs/reference/food/check_payment_status.md
   */
  PAYMENT_FAILURE_IS_SUCCESS_READ: 'payment-failure-is-success-read',
  /**
   * `get_payment_options` returns `success: false` for the *valid business
   * state* "no payment methods available for this cart" — not a tool error.
   * Source: docs/reference/food/get_payment_options.md
   */
  BUSINESS_STATE_AS_FAILURE: 'business-state-as-failure',
  /**
   * `get_food_cart`'s `data` shape depends on whether the user is UPI
   * whitelisted: `availablePaymentMethods` + `paymentOptions` are present for
   * non-whitelisted users and *absent* for whitelisted ones.
   * Source: docs/reference/food/get_food_cart.md
   */
  CART_SHAPE_VARIES_BY_WHITELIST: 'cart-shape-varies-by-whitelist',
  /** Failure envelope carrying `data.recentOrders` next to `error`. */
  FAILURE_CARRIES_DATA: 'failure-carries-data',
  /** Failure envelope carrying a top-level `hint` next to `error`. */
  FAILURE_CARRIES_HINT: 'failure-carries-hint',
  /**
   * Dineout's `get_available_slots` puts its payload at the envelope root with
   * no `data` wrapper; `get_booking_status` uses `order` instead of `data`.
   * Modelled here for completeness — Dineout tools land after the Food and
   * Instamart servers (see README "Coverage").
   */
  ROOT_LEVEL_PAYLOAD: 'root-level-payload',
  ORDER_KEYED_PAYLOAD: 'order-keyed-payload',
} as const;

export type EnvelopeQuirk = (typeof ENVELOPE_QUIRKS)[keyof typeof ENVELOPE_QUIRKS];

export function ok<T>(data: T, message?: string): SwiggySuccessEnvelope<T> {
  return message === undefined ? { success: true, data } : { success: true, data, message };
}

export interface FailOptions {
  reportLink?: string;
  reportHint?: string;
  /** Top-level `hint` — UPI place-order / checkout failures. */
  hint?: string;
  /** `data` alongside `error` — Cash place-order failures carry recentOrders. */
  data?: Record<string, unknown>;
}

export function fail(message: string, opts: FailOptions = {}): SwiggyFailureEnvelope {
  const error: SwiggyErrorBody = { message };
  // Swiggy attaches the diagnostic pair only when it captured a bundle, so a
  // client must treat both as optional. We mirror that: opt-in, never default.
  if (opts.reportLink !== undefined) error.reportLink = opts.reportLink;
  if (opts.reportHint !== undefined) error.reportHint = opts.reportHint;

  const envelope: SwiggyFailureEnvelope = { success: false, error };
  if (opts.hint !== undefined) envelope.hint = opts.hint;
  if (opts.data !== undefined) envelope.data = opts.data;
  return envelope;
}

/**
 * A failure with the diagnostic pair populated, as Swiggy does when it has a
 * bundle to share. `report_error` on each server mints the same link shape.
 */
export function failWithReport(message: string, reportId: string): SwiggyFailureEnvelope {
  return fail(message, {
    reportLink: `https://mcp.swiggy.com/builders/report/${reportId}`,
    reportHint: 'Run report_error to share diagnostics',
  });
}

/** Envelope with the payload at the root — Dineout `get_available_slots`. */
export function okAtRoot<T extends Record<string, unknown>>(
  payload: T,
  message?: string,
): { success: true; message?: string } & T {
  return message === undefined
    ? { success: true, ...payload }
    : { success: true, message, ...payload };
}

/** Envelope keyed on `order` rather than `data` — Dineout `get_booking_status`. */
export function okAsOrder<T>(order: T, message?: string): { success: true; order: T; message?: string } {
  return message === undefined ? { success: true, order } : { success: true, order, message };
}

export function isSuccess<T>(e: SwiggyEnvelope<T>): e is SwiggySuccessEnvelope<T> {
  return e.success;
}
