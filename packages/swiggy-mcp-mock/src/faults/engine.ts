import type { FaultKind } from './catalog.js';
import { FAULTS } from './catalog.js';

/**
 * A single armed fault. `tools` scopes it; omitting `tools` arms it for every
 * tool on the server, which is almost never what you want except for
 * RATE_LIMITED and UNAUTHENTICATED.
 */
export interface FaultRule {
  kind: FaultKind;
  /** Tool names this rule applies to. Empty/omitted = all tools. */
  tools?: string[];
  /**
   * How many times to fire before the rule retires. `Infinity` for a sticky
   * condition (a permanently closed restaurant), a small integer for a
   * transient one (one 503 then recovery) — the latter is what makes
   * retry-logic tests meaningful.
   */
  times?: number;
  /** Fire only on the Nth+ matching call (1-based). Default 1. */
  afterCalls?: number;
  /** For SLOW_RESPONSE: how long to stall, in ms. */
  delayMs?: number;
  /** For RATE_LIMITED: the Retry-After value, in seconds. */
  retryAfterSeconds?: number;
  /** Narrow the rule to a specific entity (restaurantId, spinId, …). */
  targetId?: string;
}

interface ArmedRule extends FaultRule {
  remaining: number;
  matched: number;
}

/** What the engine tells a tool handler to do. */
export interface FaultDecision {
  kind: FaultKind;
  delayMs: number;
  retryAfterSeconds: number;
  targetId: string | undefined;
}

export class FaultEngine {
  private rules: ArmedRule[] = [];

  arm(rule: FaultRule): void {
    this.rules.push({
      ...rule,
      remaining: rule.times ?? 1,
      matched: 0,
    });
  }

  armAll(rules: readonly FaultRule[]): void {
    for (const r of rules) this.arm(r);
  }

  clear(): void {
    this.rules = [];
  }

  /** Rules still armed — exposed so tests can assert a fault actually fired. */
  get armed(): readonly FaultRule[] {
    return this.rules.filter((r) => r.remaining > 0);
  }

  /**
   * Consult (and consume) the first matching rule for this tool call.
   * Returns undefined when the call should proceed normally.
   */
  consult(tool: string, targetId?: string): FaultDecision | undefined {
    for (const rule of this.rules) {
      if (rule.remaining <= 0) continue;
      if (rule.tools && rule.tools.length > 0 && !rule.tools.includes(tool)) continue;
      if (rule.targetId !== undefined && rule.targetId !== targetId) continue;

      rule.matched += 1;
      if (rule.matched < (rule.afterCalls ?? 1)) continue;

      rule.remaining -= 1;
      return {
        kind: rule.kind,
        delayMs: rule.delayMs ?? 0,
        retryAfterSeconds: rule.retryAfterSeconds ?? 23,
        targetId: rule.targetId,
      };
    }
    return undefined;
  }

  /**
   * Peek without consuming — for faults that describe a *state* rather than a
   * response (STOCK_OUT_AFTER_SEARCH mutates the catalogue, it doesn't reply).
   */
  peek(tool: string, targetId?: string): FaultDecision | undefined {
    for (const rule of this.rules) {
      if (rule.remaining <= 0) continue;
      if (rule.tools && rule.tools.length > 0 && !rule.tools.includes(tool)) continue;
      if (rule.targetId !== undefined && rule.targetId !== targetId) continue;
      return {
        kind: rule.kind,
        delayMs: rule.delayMs ?? 0,
        retryAfterSeconds: rule.retryAfterSeconds ?? 23,
        targetId: rule.targetId,
      };
    }
    return undefined;
  }
}

// ─── Scenario DSL ───────────────────────────────────────────────────────────

/**
 * Named, self-describing bundles of rules. A scenario name in a test reads as
 * the failure being asserted — `mock.scenario('checkout-5xx-but-placed')` —
 * rather than as a pile of configuration.
 */
export interface Scenario {
  name: string;
  description: string;
  rules: FaultRule[];
}

const FOOD_ORDER_TOOLS = ['place_food_order'];
const IM_ORDER_TOOLS = ['checkout'];

export const SCENARIOS: Record<string, Scenario> = {
  'happy-path': {
    name: 'happy-path',
    description: 'No faults. The baseline every other scenario is a delta from.',
    rules: [],
  },

  'place-order-5xx-but-placed': {
    name: 'place-order-5xx-but-placed',
    description:
      'place_food_order returns 503 but the order IS created server-side. A blind retry ' +
      'double-orders; only check-then-retry against get_food_orders is correct.',
    rules: [{ kind: FAULTS.ORDER_5XX_BUT_PLACED, tools: FOOD_ORDER_TOOLS, times: 1 }],
  },

  'checkout-5xx-but-placed': {
    name: 'checkout-5xx-but-placed',
    description:
      'Instamart checkout returns 503 but the order IS created. Verify against get_orders ' +
      'before retrying.',
    rules: [{ kind: FAULTS.ORDER_5XX_BUT_PLACED, tools: IM_ORDER_TOOLS, times: 1 }],
  },

  'place-order-5xx-not-placed': {
    name: 'place-order-5xx-not-placed',
    description:
      'place_food_order returns 503 and nothing landed. The correct client still checks ' +
      'first, finds nothing, and then retries.',
    rules: [{ kind: FAULTS.ORDER_5XX_NOT_PLACED, tools: FOOD_ORDER_TOOLS, times: 1 }],
  },

  'cart-expired': {
    name: 'cart-expired',
    description: 'The cart TTL elapsed mid-conversation. Rebuild and re-confirm before placing.',
    rules: [
      {
        kind: FAULTS.CART_EXPIRED,
        tools: ['get_food_cart', 'update_food_cart', 'place_food_order', 'get_cart', 'update_cart', 'checkout'],
        times: Infinity,
      },
    ],
  },

  'stock-out-after-search': {
    name: 'stock-out-after-search',
    description:
      'An Instamart SKU is in stock during search_products and gone by update_cart — the ' +
      'read-then-write race.',
    rules: [{ kind: FAULTS.STOCK_OUT_AFTER_SEARCH, tools: ['update_cart'], times: Infinity }],
  },

  'restaurant-closes-after-search': {
    name: 'restaurant-closes-after-search',
    description:
      'The restaurant is OPEN in search_restaurants and CLOSED by place_food_order. Re-run ' +
      'discovery rather than surfacing a dead end.',
    rules: [
      {
        kind: FAULTS.RESTAURANT_CLOSED_AFTER_SEARCH,
        tools: ['place_food_order', 'update_food_cart'],
        times: Infinity,
      },
    ],
  },

  'rate-limited': {
    name: 'rate-limited',
    description:
      '429 with Retry-After on the next call to any tool. Honour the header; do not stack ' +
      'it on exponential backoff.',
    rules: [{ kind: FAULTS.RATE_LIMITED, times: 1, retryAfterSeconds: 23 }],
  },

  'transient-5xx-then-recovery': {
    name: 'transient-5xx-then-recovery',
    description:
      'Two upstream failures on reads, then success — the case exponential backoff exists ' +
      'for. Order tools are untouched so retry stays safe.',
    rules: [
      {
        kind: FAULTS.UPSTREAM_ERROR,
        tools: ['search_restaurants', 'search_products', 'get_restaurant_menu'],
        times: 2,
      },
    ],
  },

  'upstream-timeout': {
    name: 'upstream-timeout',
    description: '504 on discovery calls. Retriable with backoff inside the 30s budget.',
    rules: [{ kind: FAULTS.UPSTREAM_TIMEOUT, tools: ['search_restaurants', 'search_products'], times: 1 }],
  },

  'slow-responses': {
    name: 'slow-responses',
    description: 'Every call stalls 2s. Shakes out missing timeouts and unbounded waits.',
    rules: [{ kind: FAULTS.SLOW_RESPONSE, times: Infinity, delayMs: 2000 }],
  },

  'token-expired': {
    name: 'token-expired',
    description:
      '401 / JSON-RPC -32001 on the next call. Re-run OAuth once; never retry the same token.',
    rules: [{ kind: FAULTS.UNAUTHENTICATED, times: 1 }],
  },

  'address-not-serviceable': {
    name: 'address-not-serviceable',
    description: 'Instamart does not deliver to the selected address.',
    rules: [
      {
        kind: FAULTS.ADDRESS_NOT_SERVICEABLE,
        tools: ['search_products', 'update_cart', 'checkout', 'your_go_to_items'],
        times: Infinity,
      },
    ],
  },

  'min-order-not-met': {
    name: 'min-order-not-met',
    description: 'Instamart cart is under the ₹99 floor at checkout.',
    rules: [{ kind: FAULTS.MIN_ORDER_NOT_MET, tools: IM_ORDER_TOOLS, times: Infinity }],
  },

  'no-payment-methods': {
    name: 'no-payment-methods',
    description:
      'get_payment_options returns success:false for a valid business state. Must be handled ' +
      'as "no methods", not as a tool failure.',
    rules: [{ kind: FAULTS.NO_PAYMENT_METHODS, tools: ['get_payment_options'], times: Infinity }],
  },

  'coupon-requires-online-payment': {
    name: 'coupon-requires-online-payment',
    description: 'The coupon is valid but unusable on the Cash path.',
    rules: [
      { kind: FAULTS.COUPON_REQUIRES_ONLINE_PAYMENT, tools: ['apply_food_coupon'], times: Infinity },
    ],
  },
};

export function getScenario(name: string): Scenario {
  const s = SCENARIOS[name];
  if (!s) {
    const known = Object.keys(SCENARIOS).sort().join(', ');
    throw new Error(`Unknown scenario "${name}". Known scenarios: ${known}`);
  }
  return s;
}
