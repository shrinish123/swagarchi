/**
 * Swiggy's documented quotas, per authenticated user, per server:
 *   70 requests/minute overall, 30/minute for write tools, 2x burst in 10s.
 * Successful responses carry X-RateLimit-*; throttled ones 429 + Retry-After.
 */

export interface RateLimitConfig {
  perMinute: number;
  writesPerMinute: number;
  /** Burst multiplier applied over a 10-second window. */
  burstMultiplier: number;
  burstWindowMs: number;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  perMinute: 70,
  writesPerMinute: 30,
  burstMultiplier: 2,
  burstWindowMs: 10_000,
};

export interface RateLimitVerdict {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Unix seconds at which the window resets. */
  reset: number;
  retryAfterSeconds: number;
}

interface Bucket {
  timestamps: number[];
  writeTimestamps: number[];
}

/**
 * Sliding-window counter keyed on user+server, which is how the real limiter is
 * scoped. A fixed window would let a client sail through 2x the quota across a
 * boundary and never see the 429 it needs to handle.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly config: RateLimitConfig = DEFAULT_RATE_LIMITS) {}

  check(key: string, isWrite: boolean, now: number): RateLimitVerdict {
    const bucket = this.buckets.get(key) ?? { timestamps: [], writeTimestamps: [] };
    this.buckets.set(key, bucket);

    const minuteAgo = now - 60_000;
    const burstAgo = now - this.config.burstWindowMs;
    bucket.timestamps = bucket.timestamps.filter((t) => t > minuteAgo);
    bucket.writeTimestamps = bucket.writeTimestamps.filter((t) => t > minuteAgo);

    const minuteCount = bucket.timestamps.length;
    const writeCount = bucket.writeTimestamps.length;
    const burstCount = bucket.timestamps.filter((t) => t > burstAgo).length;
    const burstCeiling = Math.round(
      (this.config.perMinute / 6) * this.config.burstMultiplier,
    );

    const limit = isWrite ? this.config.writesPerMinute : this.config.perMinute;
    const used = isWrite ? writeCount : minuteCount;

    const overSteady = used >= limit;
    const overBurst = burstCount >= burstCeiling;

    if (overSteady || overBurst) {
      const oldest = overBurst
        ? (bucket.timestamps.find((t) => t > burstAgo) ?? now)
        : ((isWrite ? bucket.writeTimestamps[0] : bucket.timestamps[0]) ?? now);
      const windowMs = overBurst ? this.config.burstWindowMs : 60_000;
      const resetMs = oldest + windowMs;
      return {
        allowed: false,
        limit,
        remaining: 0,
        reset: Math.ceil(resetMs / 1000),
        retryAfterSeconds: Math.max(1, Math.ceil((resetMs - now) / 1000)),
      };
    }

    bucket.timestamps.push(now);
    if (isWrite) bucket.writeTimestamps.push(now);

    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - used - 1),
      reset: Math.ceil((now + 60_000) / 1000),
      retryAfterSeconds: 0,
    };
  }

  reset(): void {
    this.buckets.clear();
  }
}

/**
 * Tools that mutate state, and so count against the stricter write quota.
 * Note `checkout` / `place_food_order` / `book_table` are here — the cheapest
 * way to trip the write limit in production is an over-eager retry loop.
 */
export const WRITE_TOOLS = new Set([
  'update_food_cart',
  'flush_food_cart',
  'apply_food_coupon',
  'place_food_order',
  'confirm_order',
  'update_cart',
  'clear_cart',
  'apply_coupon',
  'checkout',
  'create_address',
  'delete_address',
  'create_cart',
  'book_table',
]);
