/**
 * @bawarchi/swiggy-kit — a typed client for Swiggy's MCP servers.
 *
 * The hard parts of this platform are not the tool calls; they are the response
 * shapes (three of them, mixed within a single server), the absence of error
 * codes, and the order-placement tools that are not safe to retry. This package
 * is those problems, solved once.
 *
 * Every claim here is verified against live production by
 * `@bawarchi/swiggy-conformance` rather than taken from the docs, which
 * contradict production in a dozen measured places.
 */

// Reading responses
export { normalize, normalizeThrown } from './normalize.js';
export type { NormalizeOptions } from './normalize.js';
export { isOk, unwrap, SwiggyCallError } from './result.js';
export type { SwiggyResult, SwiggyOk, SwiggyFail, SwiggyError, DeliverySource } from './result.js';

// Classifying failures
export { classify, parseErrorText, classifierCoverage, SWIGGY_ERROR_CODES } from './classify.js';
export type { SwiggyErrorCode, Classification } from './classify.js';

// Session, retry, quota
export { SwiggySession, SWIGGY_BASE_URL } from './session.js';
export type { SessionOptions, RateLimitSnapshot, ToolCallLog } from './session.js';
export { withRetry, backoffDelay, ClientQuota, DEFAULT_RETRY, DEFAULT_QUOTA, WRITE_TOOLS } from './retry.js';
export type { RetryPolicy, QuotaConfig, Attempt, RetryOutcome } from './retry.js';

// The two guards
export { placeOrderSafely, extractOrderRefs } from './place.js';
export type { PlaceOptions, PlacementOutcome, PlacementEvent, OrderRef } from './place.js';
export { runPaymentFlow, confirmArgs, toPlacedUpiOrder, toPaymentStatusRead } from './payment.js';
export type {
  PaymentFlowOptions,
  PaymentOutcome,
  PaymentEvent,
  PlacedUpiOrder,
  PaymentStatusRead,
  PaymentStatus,
} from './payment.js';

// Generated from the live tool schemas
export * from './generated/tools.js';
export {
  FOOD_TOOL_SCHEMAS,
  INSTAMART_TOOL_SCHEMAS,
  TOOL_SCHEMAS_BY_DOMAIN,
  toolSchema,
} from './generated/schemas.js';
export type { SwiggyToolSchema } from './generated/schemas.js';
