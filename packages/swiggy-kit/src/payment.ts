import type { SwiggyResult } from './result.js';

/**
 * The headless UPI payment flow.
 *
 * A widget host gets this for free — the picker polls and auto-confirms. We are
 * headless, so we own the whole loop: share the payment link, poll within the
 * window the server gave us, and finalise exactly once.
 *
 * Two traps, both from Swiggy's own docs and both easy to get wrong:
 *
 *   - `check_payment_status` returns `success: true` for a **failed** payment.
 *     A terminal payment failure is still a successful status read. Branch on
 *     `data.status`, never on the envelope.
 *   - On Food, the poll must echo `orderId` + `addressId` + `lat` + `lng`, or
 *     the server cannot reconcile and the order stays `pending` forever — even
 *     though the money moved.
 */

export type PaymentStatus =
  | 'pending'
  | 'success'
  | 'paid'
  | 'failed'
  | 'cancelled'
  | 'cart_changed'
  | 'refund-initiated';

export interface PlacedUpiOrder {
  orderId: string;
  paasId: string;
  /** Opaque scan-or-tap page. Give this to the user; do not render your own QR. */
  bridgeUrl: string;
  isQrFlow: boolean;
  pollingIntervalInMs: number;
  maxTimeToPollForInMs: number;
  /** Food only — must be echoed back on every poll. */
  addressId?: string | undefined;
  lat?: number | undefined;
  lng?: number | undefined;
  cartId?: string | null | undefined;
}

export interface PaymentStatusRead {
  /**
   * Typed loosely on purpose: Swiggy may add a status we have not seen, and a
   * strict union would make an unknown value a type error rather than
   * something the flow can fall through and report. `PaymentStatus` documents
   * the ones we have observed.
   */
  status: string;
  terminal: boolean;
  isTerminalSuccess?: boolean;
  isTerminalFailure?: boolean;
  /** Set when the server already ran confirm_order for us. */
  confirmed?: boolean;
  orderStatus?: string;
}

export interface PaymentFlowOptions {
  order: PlacedUpiOrder;
  /** Echo args are added for you; pass through to `check_payment_status`. */
  checkStatus: (args: Record<string, unknown>) => Promise<SwiggyResult<PaymentStatusRead>>;
  /** Called at most once, and never on `refund-initiated`. */
  confirmOrder: (args: Record<string, unknown>) => Promise<SwiggyResult<unknown>>;
  /** Which server — decides the `confirm_order` argument contract. */
  domain: 'food' | 'instamart';
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (event: PaymentEvent) => void;
}

export type PaymentEvent =
  | { kind: 'awaiting-payment'; bridgeUrl: string; timeoutMs: number }
  | { kind: 'poll'; attempt: number; status: string }
  | { kind: 'terminal'; status: string }
  | { kind: 'confirming'; reason: 'success' | 'timeout' }
  | { kind: 'already-confirmed' }
  | { kind: 'refund-initiated' };

export type PaymentOutcome =
  | { status: 'paid'; confirmed: boolean; polls: number }
  | { status: 'failed'; reason: string; polls: number }
  | { status: 'refund-initiated'; polls: number }
  /** Hit the cap while still pending; `confirm_order` was fired once. */
  | { status: 'timed-out'; polls: number }
  | { status: 'error'; message: string; polls: number };

const TERMINAL_SUCCESS = new Set(['success', 'paid']);

/**
 * Drive a UPI payment to a terminal state.
 *
 * Polling is capped by `maxTimeToPollForInMs` (roughly a minute for an app
 * intent, five for scan-QR) and spaced by `pollingIntervalInMs`. The status
 * read is a ~19s long poll on the server side, so tight-looping it stresses
 * their payment cache — the interval is a floor, not a suggestion.
 */
export async function runPaymentFlow(options: PaymentFlowOptions): Promise<PaymentOutcome> {
  const {
    order,
    checkStatus,
    confirmOrder,
    domain,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
    onEvent,
  } = options;

  onEvent?.({
    kind: 'awaiting-payment',
    bridgeUrl: order.bridgeUrl,
    timeoutMs: order.maxTimeToPollForInMs,
  });

  const deadline = now() + order.maxTimeToPollForInMs;
  const pollArgs: Record<string, unknown> = { paasId: order.paasId, orderId: order.orderId };
  // Food reconciles from these; omitting them leaves a paid order pending.
  if (order.addressId !== undefined) pollArgs['addressId'] = order.addressId;
  if (order.lat !== undefined) pollArgs['lat'] = order.lat;
  if (order.lng !== undefined) pollArgs['lng'] = order.lng;
  if (order.cartId !== undefined && order.cartId !== null) pollArgs['cartId'] = order.cartId;

  let polls = 0;
  let last: PaymentStatusRead | undefined;

  while (now() < deadline) {
    polls += 1;
    const read = await checkStatus(pollArgs);

    // A transport failure on the poll is not a payment failure. The payment may
    // still be in flight, so keep polling within the window rather than
    // declaring an outcome we have not observed.
    if (!read.ok) {
      if (!read.error.retriable) {
        return { status: 'error', message: read.error.message, polls };
      }
      if (now() + order.pollingIntervalInMs >= deadline) break;
      await sleep(order.pollingIntervalInMs);
      continue;
    }

    last = read.data;
    onEvent?.({ kind: 'poll', attempt: polls, status: last.status });

    if (last.terminal) {
      onEvent?.({ kind: 'terminal', status: last.status });

      if (last.status === 'refund-initiated') {
        // Money was debited and a refund is already moving. The order will
        // never be placed, and confirming would be wrong.
        onEvent?.({ kind: 'refund-initiated' });
        return { status: 'refund-initiated', polls };
      }

      if (TERMINAL_SUCCESS.has(last.status)) {
        if (last.confirmed === true) {
          onEvent?.({ kind: 'already-confirmed' });
          return { status: 'paid', confirmed: true, polls };
        }
        // Auto-confirm did not run — usually because the poll lacked the echo
        // args. Fire it ourselves, exactly once.
        onEvent?.({ kind: 'confirming', reason: 'success' });
        const confirmed = await confirmOrder(confirmArgs(order, domain));
        return { status: 'paid', confirmed: confirmed.ok, polls };
      }

      // failed / cancelled / cart_changed. Do NOT confirm — the retry path is
      // a fresh get_payment_options, not a finalise.
      return { status: 'failed', reason: last.status, polls };
    }

    if (now() + order.pollingIntervalInMs >= deadline) break;
    await sleep(order.pollingIntervalInMs);
  }

  // Cap reached while still pending. Confirm once to finalise, so the order
  // cannot linger in PENDING_PAYMENT; a late success reconciles server-side.
  onEvent?.({ kind: 'confirming', reason: 'timeout' });
  await confirmOrder(confirmArgs(order, domain));
  void last;
  return { status: 'timed-out', polls };
}

/**
 * The per-server confirm contract. Live makes everything but `orderId`
 * optional on both servers, but the documented split still describes what each
 * actually uses to reconcile — so send what that server needs.
 */
export function confirmArgs(
  order: PlacedUpiOrder,
  domain: 'food' | 'instamart',
): Record<string, unknown> {
  if (domain === 'food') {
    const args: Record<string, unknown> = { orderId: order.orderId };
    if (order.addressId !== undefined) args['addressId'] = order.addressId;
    if (order.lat !== undefined) args['lat'] = order.lat;
    if (order.lng !== undefined) args['lng'] = order.lng;
    if (order.cartId !== undefined && order.cartId !== null) args['cartId'] = order.cartId;
    return args;
  }
  return { orderId: order.orderId, paasId: order.paasId };
}

/**
 * The fastest we will poll a payment, whatever the server asks for.
 *
 * 2.5s puts a five-minute QR wait at 24 calls a minute — responsive enough to
 * catch someone finishing a UPI payment, and roughly a third of the 70/min
 * per-server budget, leaving ~46 for everything else that household might be
 * doing while it pays. The old behaviour was 43/min, which left almost
 * nothing.
 */
export const MIN_POLL_INTERVAL_MS = 2_500;

/** Pull the UPI handoff fields out of a place-order payload. */
export function toPlacedUpiOrder(payload: unknown): PlacedUpiOrder | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const p = payload as Record<string, unknown>;
  if (typeof p['orderId'] !== 'string' || typeof p['paasId'] !== 'string') return undefined;

  return {
    orderId: p['orderId'],
    paasId: p['paasId'],
    bridgeUrl: typeof p['bridgeUrl'] === 'string' ? p['bridgeUrl'] : '',
    isQrFlow: p['isQrFlow'] === true,
    // Defaults match the documented windows if the server omits them, and the
    // server's own figure is floored rather than taken as given.
    //
    // Measured: Swiggy returns 1000 here, and obeying it literally across a
    // five-minute QR window costs ~200 calls at ~43/min — against a documented
    // budget of 70/min/user/server. One person paying for one order therefore
    // eats most of the allowance, and anything else happening for that
    // household at the same time breaches it. The two limits are Swiggy's own
    // and they contradict each other; the rate limit is the one with teeth, so
    // that is the one to respect.
    pollingIntervalInMs: Math.max(
      MIN_POLL_INTERVAL_MS,
      typeof p['pollingIntervalInMs'] === 'number' ? p['pollingIntervalInMs'] : 5_000,
    ),
    maxTimeToPollForInMs:
      typeof p['maxTimeToPollForInMs'] === 'number' ? p['maxTimeToPollForInMs'] : 60_000,
    addressId: typeof p['addressId'] === 'string' ? p['addressId'] : undefined,
    lat: typeof p['lat'] === 'number' ? p['lat'] : undefined,
    lng: typeof p['lng'] === 'number' ? p['lng'] : undefined,
    cartId: typeof p['cartId'] === 'string' ? p['cartId'] : undefined,
  };
}

/**
 * Parse a `check_payment_status` payload into a status read.
 *
 * Field names are the measured ones (`terminal`, `isTerminalSuccess`,
 * `confirmed`, `orderStatus`). `terminal` is derived from the status when the
 * server omits the flag, so an older payload shape still terminates the poll
 * instead of spinning until the cap.
 */
export function toPaymentStatusRead(payload: unknown): PaymentStatusRead | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const p = payload as Record<string, unknown>;
  const status = p['status'];
  if (typeof status !== 'string') return undefined;

  const KNOWN_TERMINAL = new Set([
    'success',
    'paid',
    'failed',
    'cancelled',
    'cart_changed',
    'refund-initiated',
  ]);

  return {
    status,
    terminal: typeof p['terminal'] === 'boolean' ? p['terminal'] : KNOWN_TERMINAL.has(status),
    ...(typeof p['isTerminalSuccess'] === 'boolean'
      ? { isTerminalSuccess: p['isTerminalSuccess'] }
      : {}),
    ...(typeof p['isTerminalFailure'] === 'boolean'
      ? { isTerminalFailure: p['isTerminalFailure'] }
      : {}),
    ...(typeof p['confirmed'] === 'boolean' ? { confirmed: p['confirmed'] } : {}),
    ...(typeof p['orderStatus'] === 'string' ? { orderStatus: p['orderStatus'] } : {}),
  };
}
