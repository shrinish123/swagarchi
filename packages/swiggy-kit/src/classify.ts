/**
 * Turning Swiggy's error prose into something you can branch on.
 *
 * Swiggy has no `error.code` field. Their docs say a symbolic registry is
 * planned and explicitly instruct clients to classify by message text and HTTP
 * status in the meantime. This is that classifier.
 *
 * The codes below mirror the names Swiggy has published for the future
 * registry, so when it ships this module becomes a thin pass-through instead of
 * a rewrite.
 */

export const SWIGGY_ERROR_CODES = [
  // Transport / auth
  'UNAUTHENTICATED',
  'TOKEN_EXPIRED',
  'SESSION_REVOKED',
  'INSUFFICIENT_SCOPE',
  'RATE_LIMITED',
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_ERROR',
  'INTERNAL_ERROR',
  // Food
  'RESTAURANT_CLOSED',
  'ITEM_UNAVAILABLE',
  'COUPON_INVALID',
  'COUPON_NOT_APPLICABLE',
  'COUPON_REQUIRES_ONLINE_PAYMENT',
  'CART_EMPTY',
  'CART_VALUE_EXCEEDED',
  // Instamart
  'ITEM_OUT_OF_STOCK',
  'ADDRESS_NOT_SERVICEABLE',
  'MIN_ORDER_NOT_MET',
  // Shared
  'CART_EXPIRED',
  'ADDRESS_NOT_FOUND',
  'ORDER_NOT_FOUND',
  'PAYMENT_FAILED',
  // Fallback
  'UNKNOWN',
] as const;

export type SwiggyErrorCode = (typeof SWIGGY_ERROR_CODES)[number];

interface Rule {
  code: SwiggyErrorCode;
  /** Matched against the lower-cased message. */
  match: RegExp;
  retriable: boolean;
  /** Where the pattern came from — measured beats guessed. */
  source: 'measured' | 'documented';
}

/**
 * Order matters: the first match wins, so specific patterns precede general
 * ones. `measured` rules were captured from live production by
 * `@bawarchi/swiggy-conformance`; `documented` rules come from Swiggy's error
 * and recipe pages and are still unverified.
 */
const RULES: Rule[] = [
  // ─── measured against production ───
  {
    // "Address with ID not-a-real-address not found"
    code: 'ADDRESS_NOT_FOUND',
    match: /address with id .* not found|invalid addressid/,
    retriable: false,
    source: 'measured',
  },
  {
    // "Cannot resolve session. Please authenticate again." / invalid_token
    code: 'UNAUTHENTICATED',
    match: /cannot resolve session|invalid_token|incorrect alg in mcp jwt|unauthenticated/,
    retriable: false,
    source: 'measured',
  },

  // ─── from Swiggy's documentation, not yet observed ───
  { code: 'RATE_LIMITED', match: /too many requests|rate limit/, retriable: true, source: 'documented' },
  {
    code: 'CART_EXPIRED',
    match: /cart has expired|cart expired/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'CART_EMPTY',
    match: /cart is empty|your cart is empty/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'CART_VALUE_EXCEEDED',
    match: /not allowed for cart values|exceeds .*cap/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'RESTAURANT_CLOSED',
    match: /restaurant is (currently )?closed|not accepting orders/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'ITEM_OUT_OF_STOCK',
    match: /out of stock/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'ITEM_UNAVAILABLE',
    match: /(is )?currently unavailable|item unavailable/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'ADDRESS_NOT_SERVICEABLE',
    match: /do not deliver|not serviceable|we don't deliver/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'MIN_ORDER_NOT_MET',
    match: /minimum order value/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'COUPON_REQUIRES_ONLINE_PAYMENT',
    match: /requires online payment/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'COUPON_NOT_APPLICABLE',
    match: /add items worth|not applicable/,
    retriable: false,
    source: 'documented',
  },
  { code: 'COUPON_INVALID', match: /invalid coupon/, retriable: false, source: 'documented' },
  {
    code: 'ORDER_NOT_FOUND',
    match: /order not found|no such order/,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'UPSTREAM_TIMEOUT',
    match: /timeout|timed out/,
    retriable: true,
    source: 'documented',
  },
  {
    code: 'UPSTREAM_ERROR',
    match: /upstream service (unavailable|returned an error)|service unavailable/,
    retriable: true,
    source: 'documented',
  },
  {
    code: 'VALIDATION_ERROR',
    // The MCP SDK's own shape for a schema violation, plus Swiggy's phrasing.
    match: /^(invalid|missing)\b|input validation error|required at /,
    retriable: false,
    source: 'documented',
  },
  {
    code: 'INTERNAL_ERROR',
    match: /something went wrong|internal error/,
    retriable: true,
    source: 'documented',
  },
];

/** HTTP status → code, used when the failure never reached the tool layer. */
const STATUS_RULES: Array<{ status: number; code: SwiggyErrorCode; retriable: boolean }> = [
  { status: 401, code: 'UNAUTHENTICATED', retriable: false },
  { status: 403, code: 'INSUFFICIENT_SCOPE', retriable: false },
  { status: 404, code: 'NOT_FOUND', retriable: false },
  { status: 419, code: 'SESSION_REVOKED', retriable: false },
  { status: 429, code: 'RATE_LIMITED', retriable: true },
  { status: 500, code: 'INTERNAL_ERROR', retriable: true },
  { status: 502, code: 'UPSTREAM_ERROR', retriable: true },
  { status: 503, code: 'UPSTREAM_ERROR', retriable: true },
  { status: 504, code: 'UPSTREAM_TIMEOUT', retriable: true },
];

export interface Classification {
  code: SwiggyErrorCode;
  retriable: boolean;
}

/**
 * Classify a failure. HTTP status wins when present — it is a stronger signal
 * than prose, and a 429 must be honoured whatever the body says.
 */
export function classify(message: string, httpStatus?: number): Classification {
  if (httpStatus !== undefined) {
    const byStatus = STATUS_RULES.find((r) => r.status === httpStatus);
    if (byStatus) return { code: byStatus.code, retriable: byStatus.retriable };
    if (httpStatus >= 500) return { code: 'UPSTREAM_ERROR', retriable: true };
  }

  const normalized = message.toLowerCase().trim();
  for (const rule of RULES) {
    if (rule.match.test(normalized)) return { code: rule.code, retriable: rule.retriable };
  }

  // Unknown failures are NOT retriable. Retrying something we do not understand
  // is how a client double-orders someone's dinner.
  return { code: 'UNKNOWN', retriable: false };
}

/** Which rules are backed by observation — surfaced so gaps stay visible. */
export function classifierCoverage(): { measured: SwiggyErrorCode[]; documented: SwiggyErrorCode[] } {
  return {
    measured: RULES.filter((r) => r.source === 'measured').map((r) => r.code),
    documented: RULES.filter((r) => r.source === 'documented').map((r) => r.code),
  };
}

// ─── message cleanup ────────────────────────────────────────────────────────

/**
 * Production appends two boilerplate lines to every failure:
 *
 *   Address with ID xyz not found          ← the only useful line
 *   Report ID: ERR-MSM1KS55-B74P
 *   Something went wrong. If this persists, quote report ID: … mcp-support@swiggy.in.
 *
 * Showing all three to a user is noise, and classifying on the concatenation
 * would match "something went wrong" on every single error. Split them.
 */
export function parseErrorText(text: string): { message: string; reportId: string | undefined } {
  const reportId = /Report ID:\s*([A-Z0-9-]+)/i.exec(text)?.[1];

  const meaningful = text
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^report id:/i.test(line) &&
        !/^something went wrong/i.test(line),
    );

  return {
    message: meaningful[0] ?? text.trim(),
    reportId,
  };
}
