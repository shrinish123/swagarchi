/**
 * The fault catalogue. Every entry is a failure mode Swiggy's docs warn about
 * or that the platform's shape makes reachable — not invented adversity.
 */

export const FAULTS = {
  /** Cart TTL elapsed. Client must rebuild and re-confirm. */
  CART_EXPIRED: 'CART_EXPIRED',
  /**
   * The item was in stock at search time and gone by cart time. The classic
   * read-then-write race; a client that trusts its search snapshot breaks.
   */
  STOCK_OUT_AFTER_SEARCH: 'STOCK_OUT_AFTER_SEARCH',
  /** Restaurant flipped OPEN → CLOSED between search and order. */
  RESTAURANT_CLOSED_AFTER_SEARCH: 'RESTAURANT_CLOSED_AFTER_SEARCH',
  /**
   * The trap this package exists for: order placement returns 5xx *after* the
   * order actually landed. A blind retry double-orders. The only correct
   * response is check-then-retry against get_food_orders / get_orders.
   */
  ORDER_5XX_BUT_PLACED: 'ORDER_5XX_BUT_PLACED',
  /** Order placement genuinely failed with 5xx; nothing landed. Retry is safe. */
  ORDER_5XX_NOT_PLACED: 'ORDER_5XX_NOT_PLACED',
  /** 429 + Retry-After. Honour the header; don't stack it on backoff. */
  RATE_LIMITED: 'RATE_LIMITED',
  /** Upstream timeout (504). Retriable with backoff. */
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  /** Upstream error (502/503). Retriable with backoff. */
  UPSTREAM_ERROR: 'UPSTREAM_ERROR',
  /** Internal error (500 / JSON-RPC -32603). */
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  /** Expired/invalid token → 401 / JSON-RPC -32001. Re-auth, never retry. */
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  /** Artificial latency, in ms. Exercises timeout and long-poll handling. */
  SLOW_RESPONSE: 'SLOW_RESPONSE',
  /** Instamart: this address isn't in a serviceable polygon. */
  ADDRESS_NOT_SERVICEABLE: 'ADDRESS_NOT_SERVICEABLE',
  /** Instamart: cart below the ₹99 floor. */
  MIN_ORDER_NOT_MET: 'MIN_ORDER_NOT_MET',
  /** Dineout: the slot went while the user was deciding. */
  SLOT_UNAVAILABLE: 'SLOT_UNAVAILABLE',
  /** Coupon rejected at apply time. */
  COUPON_INVALID: 'COUPON_INVALID',
  /** Coupon valid but needs online payment — unusable on the COD path. */
  COUPON_REQUIRES_ONLINE_PAYMENT: 'COUPON_REQUIRES_ONLINE_PAYMENT',
  /** get_payment_options finds no usable method (returns success:false). */
  NO_PAYMENT_METHODS: 'NO_PAYMENT_METHODS',
} as const;

export type FaultKind = (typeof FAULTS)[keyof typeof FAULTS];

/**
 * Message text the real server emits for each fault. Until Swiggy ships the
 * symbolic `error.code` registry, clients must classify by *this text* — so the
 * exact wording is part of the contract this mock reproduces.
 */
export const FAULT_MESSAGES: Record<FaultKind, string> = {
  [FAULTS.CART_EXPIRED]: 'Your cart has expired. Please add items again.',
  [FAULTS.STOCK_OUT_AFTER_SEARCH]: 'Item is out of stock at this location',
  [FAULTS.RESTAURANT_CLOSED_AFTER_SEARCH]: 'Restaurant is currently closed and not accepting orders',
  [FAULTS.ORDER_5XX_BUT_PLACED]: 'Upstream service unavailable while placing the order',
  [FAULTS.ORDER_5XX_NOT_PLACED]: 'Upstream service unavailable while placing the order',
  [FAULTS.RATE_LIMITED]: 'Too many requests. Please retry after some time.',
  [FAULTS.UPSTREAM_TIMEOUT]: 'Request to upstream service timeout',
  [FAULTS.UPSTREAM_ERROR]: 'Upstream service returned an error',
  [FAULTS.INTERNAL_ERROR]: 'Something went wrong. Please try again.',
  [FAULTS.UNAUTHENTICATED]: 'Cannot resolve session. Please authenticate again.',
  [FAULTS.SLOW_RESPONSE]: '',
  [FAULTS.ADDRESS_NOT_SERVICEABLE]: 'We do not deliver to this address yet',
  [FAULTS.MIN_ORDER_NOT_MET]: 'Minimum order value of ₹99 not met',
  [FAULTS.SLOT_UNAVAILABLE]: 'Selected slot is no longer available',
  [FAULTS.COUPON_INVALID]: 'Invalid coupon code',
  [FAULTS.COUPON_REQUIRES_ONLINE_PAYMENT]: 'This coupon requires online payment',
  [FAULTS.NO_PAYMENT_METHODS]: 'No payment methods available for this cart',
};

/** HTTP status the fault surfaces as. 200 means "domain failure in-envelope". */
export const FAULT_HTTP_STATUS: Record<FaultKind, number> = {
  [FAULTS.CART_EXPIRED]: 200,
  [FAULTS.STOCK_OUT_AFTER_SEARCH]: 200,
  [FAULTS.RESTAURANT_CLOSED_AFTER_SEARCH]: 200,
  [FAULTS.ORDER_5XX_BUT_PLACED]: 503,
  [FAULTS.ORDER_5XX_NOT_PLACED]: 503,
  [FAULTS.RATE_LIMITED]: 429,
  [FAULTS.UPSTREAM_TIMEOUT]: 504,
  [FAULTS.UPSTREAM_ERROR]: 502,
  [FAULTS.INTERNAL_ERROR]: 500,
  [FAULTS.UNAUTHENTICATED]: 401,
  [FAULTS.SLOW_RESPONSE]: 200,
  [FAULTS.ADDRESS_NOT_SERVICEABLE]: 200,
  [FAULTS.MIN_ORDER_NOT_MET]: 200,
  [FAULTS.SLOT_UNAVAILABLE]: 200,
  [FAULTS.COUPON_INVALID]: 200,
  [FAULTS.COUPON_REQUIRES_ONLINE_PAYMENT]: 200,
  [FAULTS.NO_PAYMENT_METHODS]: 200,
};
