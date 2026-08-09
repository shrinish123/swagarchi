import type { SwiggyResult } from './result.js';

/**
 * Placing an order safely.
 *
 * `place_food_order`, `checkout` and `book_table` are **not idempotent**.
 * Swiggy's own guidance: on a 5xx or network error, wait 2–5 seconds, ask
 * whether the order actually landed, and only retry if it did not.
 *
 * The failure this prevents is not a bare retry loop — placement clears the
 * cart, so a second identical call usually just fails. It is an **agent
 * re-running its plan**: rebuild the cart, place again. That is exactly what an
 * LLM does with an error it does not understand, and it charges a real person
 * twice. Which is why this is a code-level gate and not a line in a prompt.
 */

export interface OrderRef {
  orderId: string;
  /** Status as the server reported it, for the caller to surface. */
  status?: string | undefined;
}

export interface PlaceOptions<T> {
  /**
   * Performs the placement. Called at most `maxAttempts` times, and only ever
   * again after `checkPlaced` has confirmed nothing landed.
   */
  place: () => Promise<SwiggyResult<T>>;
  /**
   * Lists recent orders — `get_food_orders` or `get_orders`. Must reflect
   * orders placed moments ago; this is the entire safety mechanism.
   */
  checkPlaced: () => Promise<OrderRef[]>;
  /**
   * Orders that already existed before we started. Anything outside this set
   * afterwards is ours. Without it, a user's earlier order looks like our
   * successful placement and we would report a false success.
   */
  knownOrderIds?: Iterable<string>;
  /** Swiggy says 2–5s before checking; the write may not be visible instantly. */
  settleMs?: number;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Surfaced so a caller can log or explain what happened. */
  onEvent?: (event: PlacementEvent) => void;
}

export type PlacementEvent =
  | { kind: 'attempt'; attempt: number }
  | { kind: 'failed'; attempt: number; code: string; retriable: boolean }
  | { kind: 'verifying'; attempt: number }
  | { kind: 'landed-despite-error'; orderId: string }
  | { kind: 'nothing-landed'; attempt: number }
  | { kind: 'giving-up'; reason: string };

export type PlacementOutcome<T> =
  /** The call succeeded normally. */
  | { status: 'placed'; result: SwiggyResult<T>; attempts: number }
  /**
   * The call failed but verification found the order. Treat as success — this
   * is the case a naive client turns into a double order.
   */
  | { status: 'placed-despite-error'; orderId: string; attempts: number }
  /** Nothing landed and we ran out of attempts, or the failure was terminal. */
  | { status: 'not-placed'; result: SwiggyResult<T>; attempts: number }
  /**
   * We could not determine whether an order exists. The caller must NOT retry;
   * it must ask the user or check the Swiggy app. Silence here is the dangerous
   * outcome, so it gets its own status rather than being folded into failure.
   */
  | { status: 'indeterminate'; reason: string; attempts: number };

export async function placeOrderSafely<T>(options: PlaceOptions<T>): Promise<PlacementOutcome<T>> {
  const {
    place,
    checkPlaced,
    settleMs = 3_000,
    maxAttempts = 2,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    onEvent,
  } = options;

  const known = new Set(options.knownOrderIds ?? []);
  let attempts = 0;
  let lastResult: SwiggyResult<T> | undefined;

  while (attempts < maxAttempts) {
    attempts += 1;
    onEvent?.({ kind: 'attempt', attempt: attempts });

    lastResult = await place();
    if (lastResult.ok) return { status: 'placed', result: lastResult, attempts };

    const { code, retriable } = lastResult.error;
    onEvent?.({ kind: 'failed', attempt: attempts, code, retriable });

    // A terminal domain failure — closed restaurant, cart over the cap — means
    // no order exists and never will. Checking would be wasted quota.
    if (!retriable) return { status: 'not-placed', result: lastResult, attempts };

    // Retriable means the request may or may not have committed. Never assume.
    await sleep(settleMs);
    onEvent?.({ kind: 'verifying', attempt: attempts });

    let landed: OrderRef | undefined;
    try {
      const orders = await checkPlaced();
      landed = orders.find((o) => !known.has(o.orderId));
    } catch (err) {
      // We cannot see the order list, so we cannot know. Retrying now risks a
      // duplicate; that is strictly worse than stopping and asking.
      const reason = `could not verify whether the order landed: ${
        err instanceof Error ? err.message : String(err)
      }`;
      onEvent?.({ kind: 'giving-up', reason });
      return { status: 'indeterminate', reason, attempts };
    }

    if (landed) {
      onEvent?.({ kind: 'landed-despite-error', orderId: landed.orderId });
      return { status: 'placed-despite-error', orderId: landed.orderId, attempts };
    }

    onEvent?.({ kind: 'nothing-landed', attempt: attempts });
  }

  onEvent?.({ kind: 'giving-up', reason: `no order after ${attempts} attempt(s)` });
  return { status: 'not-placed', result: lastResult!, attempts };
}

/** Pull order ids out of a `get_food_orders` / `get_orders` payload. */
export function extractOrderRefs(payload: unknown): OrderRef[] {
  if (typeof payload !== 'object' || payload === null) return [];
  const orders = (payload as { orders?: unknown }).orders;
  if (!Array.isArray(orders)) return [];

  return orders.flatMap((entry): OrderRef[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    const record = entry as Record<string, unknown>;
    const orderId = record['orderId'];
    if (typeof orderId !== 'string') return [];
    // Food uses `orderStatus`, Instamart `status` — accept either.
    const status = record['orderStatus'] ?? record['status'];
    return [{ orderId, status: typeof status === 'string' ? status : undefined }];
  });
}
