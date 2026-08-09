/**
 * @bawarchi/swiggy-kit — a typed client for Swiggy's MCP servers.
 *
 * The hard parts of this platform are not the tool calls; they are the response
 * shapes (three of them, mixed within a single server), the absence of error
 * codes, and the order-placement tools that are not safe to retry. This package
 * is those three problems, solved once.
 *
 * Everything here is verified against live production by
 * `@bawarchi/swiggy-conformance` rather than derived from the docs, which
 * contradict production in a dozen measured places.
 */
export { normalize, normalizeThrown } from './normalize.js';
export type { NormalizeOptions } from './normalize.js';
export { isOk, unwrap, SwiggyCallError } from './result.js';
export type { SwiggyResult, SwiggyOk, SwiggyFail, SwiggyError, DeliverySource } from './result.js';
export { classify, parseErrorText, classifierCoverage, SWIGGY_ERROR_CODES } from './classify.js';
export type { SwiggyErrorCode, Classification } from './classify.js';
