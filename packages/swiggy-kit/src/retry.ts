/**
 * Retry, backoff, and client-side rate limiting.
 *
 * Swiggy's guidance, condensed: exponential backoff with jitter from 500ms,
 * a 30-second wall-clock budget for user-facing flows, `Retry-After` honoured
 * rather than stacked on top of backoff, and 70 requests/minute/server (30 for
 * writes) with a 2× burst allowance over 10 seconds.
 *
 * The quotas are enforced *locally* here rather than only reacted to. Waiting
 * 200ms before a call you know would be throttled is strictly better than
 * being blocked and having to back off — and their docs are explicit that
 * repeated attempts after a block extend the incident.
 */

export interface RetryPolicy {
  /** Total attempts including the first. Swiggy's own sample uses 4. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Hard wall-clock ceiling across all attempts. */
  budgetMs: number;
  /** Injected so tests need no real waiting. */
  sleep: (ms: number) => Promise<void>;
  /** Injected so jitter is deterministic under test. */
  random: () => number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  budgetMs: 30_000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
};

/** 500 → 1000 → 2000 → 4000, each with up to 30% added jitter. */
export function backoffDelay(attempt: number, policy: RetryPolicy): number {
  const base = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
  return Math.round(base + policy.random() * base * 0.3);
}

export interface Attempt<T> {
  /** The outcome. `retriable` decides whether another attempt happens. */
  value: T;
  retriable: boolean;
  /** Seconds from a `Retry-After` header, when the server sent one. */
  retryAfterSeconds?: number | undefined;
}

export interface RetryOutcome<T> {
  value: T;
  attempts: number;
  /** True when we stopped because the budget ran out rather than succeeding. */
  budgetExhausted: boolean;
}

/**
 * Run `fn` until it reports a non-retriable outcome, attempts run out, or the
 * wall-clock budget is spent.
 *
 * Deliberately generic over the *outcome* rather than catching exceptions: this
 * package models failure as a value (`SwiggyResult`), and a retry helper that
 * only understood `throw` would not see most of them.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<Attempt<T>>,
  policy: RetryPolicy = DEFAULT_RETRY,
  now: () => number = Date.now,
): Promise<RetryOutcome<T>> {
  const startedAt = now();
  let attempt = 0;
  let last: Attempt<T> | undefined;

  while (attempt < policy.maxAttempts) {
    attempt += 1;
    last = await fn(attempt);
    if (!last.retriable) return { value: last.value, attempts: attempt, budgetExhausted: false };
    if (attempt >= policy.maxAttempts) break;

    // Honour Retry-After as given. Stacking exponential backoff on top of a
    // server-supplied delay is what turns a throttle into an outage.
    const delay =
      last.retryAfterSeconds !== undefined
        ? last.retryAfterSeconds * 1000
        : backoffDelay(attempt, policy);

    const elapsed = now() - startedAt;
    if (elapsed + delay > policy.budgetMs) {
      return { value: last.value, attempts: attempt, budgetExhausted: true };
    }
    await policy.sleep(delay);
  }

  return {
    value: last!.value,
    attempts: attempt,
    budgetExhausted: now() - startedAt >= policy.budgetMs,
  };
}

// ─── client-side quota ──────────────────────────────────────────────────────

export interface QuotaConfig {
  perMinute: number;
  writesPerMinute: number;
  burstPerTenSeconds: number;
}

/** Swiggy's published quotas, per authenticated user per server. */
export const DEFAULT_QUOTA: QuotaConfig = {
  perMinute: 70,
  writesPerMinute: 30,
  burstPerTenSeconds: 23, // (70/6) × 2
};

/**
 * Sliding-window limiter. Delays a call rather than letting it be rejected,
 * because a 429 costs a round trip and — per Swiggy's docs — repeated attempts
 * after a block extend the block.
 */
export class ClientQuota {
  private readonly calls: number[] = [];
  private readonly writes: number[] = [];

  constructor(
    private readonly config: QuotaConfig = DEFAULT_QUOTA,
    private readonly now: () => number = Date.now,
  ) {}

  /** How long to wait before this call would be within quota. 0 = go now. */
  delayFor(isWrite: boolean): number {
    const t = this.now();
    this.prune(t);

    const waits = [
      waitUntilBelow(this.calls, this.config.perMinute, 60_000, t),
      waitUntilBelow(this.calls, this.config.burstPerTenSeconds, 10_000, t),
    ];
    if (isWrite) waits.push(waitUntilBelow(this.writes, this.config.writesPerMinute, 60_000, t));

    return Math.max(0, ...waits);
  }

  record(isWrite: boolean): void {
    const t = this.now();
    this.calls.push(t);
    if (isWrite) this.writes.push(t);
    this.prune(t);
  }

  private prune(t: number): void {
    const cutoff = t - 60_000;
    while (this.calls.length > 0 && this.calls[0]! <= cutoff) this.calls.shift();
    while (this.writes.length > 0 && this.writes[0]! <= cutoff) this.writes.shift();
  }
}

function waitUntilBelow(stamps: number[], limit: number, windowMs: number, now: number): number {
  const inWindow = stamps.filter((s) => s > now - windowMs);
  if (inWindow.length < limit) return 0;
  // The oldest call in the window has to age out before there is room.
  const oldest = inWindow[inWindow.length - limit]!;
  return Math.max(0, oldest + windowMs - now);
}

/**
 * Tools that mutate state and so count against the stricter write quota.
 * Derived from the live tool list; order placement is here because the
 * cheapest way to trip the write limit in production is an over-eager retry.
 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  'update_food_cart',
  'flush_food_cart',
  'apply_food_coupon',
  'place_food_order',
  'confirm_order',
  'update_cart',
  'clear_cart',
  'checkout',
  'create_cart',
  'book_table',
  'report_error',
]);
