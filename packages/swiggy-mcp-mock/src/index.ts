import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Clock } from './clock.js';
import { manualClock, systemClock } from './clock.js';
import { FaultEngine, getScenario } from './faults/engine.js';
import type { FaultRule, Scenario } from './faults/engine.js';
import { registerFoodTools } from './servers/food.js';
import { registerInstamartTools } from './servers/instamart.js';
import type { EnvelopeDelivery, ServerContext, ToolCallEvent } from './servers/shared.js';
import type { PaymentStatus } from './types.js';
import { World } from './world/world.js';

export * from './envelope.js';
export * from './types.js';
export { FAULTS, FAULT_MESSAGES, FAULT_HTTP_STATUS } from './faults/catalog.js';
export type { FaultKind } from './faults/catalog.js';
export { SCENARIOS, getScenario } from './faults/engine.js';
export type { FaultRule, Scenario } from './faults/engine.js';
export { manualClock, systemClock, DEFAULT_EPOCH_MS } from './clock.js';
export type { Clock, ManualClock } from './clock.js';
export { World, FOOD_CART_CAP_INR, INSTAMART_MIN_ORDER_INR, CART_TTL_MS } from './world/world.js';
export { RateLimiter, DEFAULT_RATE_LIMITS, WRITE_TOOLS } from './http/ratelimit.js';
export type { RateLimitConfig, RateLimitVerdict } from './http/ratelimit.js';
export { UpstreamError, RateLimitError } from './servers/shared.js';
export type { EnvelopeDelivery, ToolCallEvent } from './servers/shared.js';
export { deliveryFor, isVerifiedDelivery, INSTAMART_ABSENT_LIVE } from './delivery.js';
export type { DeliveryMode } from './delivery.js';
export { startMockServer } from './http/host.js';
export type { MockServerHandle, MockServerOptions } from './http/host.js';

/** Domains this mock currently implements. Dineout lands after Food + Instamart. */
export type MockDomain = 'food' | 'instamart';

export interface MockOptions {
  /**
   * Seed for the deterministic PRNG. Fixed by default so CI runs are
   * reproducible; pass a varying value only if you *want* flakiness.
   */
  seed?: number | string;
  /** Defaults to a manual clock at a fixed epoch, so TTL tests need no sleeps. */
  clock?: Clock;
  /**
   * Defaults to `'faithful'`: the mode is chosen per tool from measurements of
   * the live server (ADR 0005). Force a single mode only to pin one branch of a
   * normalizer in a test.
   */
  envelopeDelivery?: EnvelopeDelivery;
  /**
   * UPI whitelisting flips `get_food_cart`'s response shape. Default true —
   * the shape new integrations actually meet.
   */
  upiWhitelisted?: boolean;
  /** Instamart coupon tools are gated; default false, matching a fresh account. */
  couponsWhitelisted?: boolean;
  /** Prefixed onto every addressLine, as production does. */
  userName?: string;
  /** Scripted outcome for UPI payments. Default `success`. */
  paymentOutcome?: Exclude<PaymentStatus, 'pending'>;
  /**
   * Delay before that outcome becomes visible. Default 0 so the happy path is
   * one poll; raise it to force a client to implement the capped loop.
   */
  paymentResolveAfterMs?: number;
  /** Observability hook — receives one event per tool call. */
  onToolCall?: (event: ToolCallEvent) => void;
}

/**
 * A configured mock of the Swiggy MCP estate.
 *
 * ```ts
 * const mock = createMock({ seed: 'ci' });
 * mock.scenario('checkout-5xx-but-placed');
 * const server = mock.server('instamart');
 * ```
 */
export class MockSwiggy {
  readonly world: World;
  readonly faults = new FaultEngine();
  readonly clock: Clock;
  readonly sessionId: string;

  private readonly envelopeDelivery: EnvelopeDelivery;
  private readonly paymentScript: {
    outcome: Exclude<PaymentStatus, 'pending'>;
    resolveAfterMs: number;
  };
  private readonly onToolCall: ((event: ToolCallEvent) => void) | undefined;
  private appliedScenario: string | undefined;

  constructor(options: MockOptions = {}) {
    this.clock = options.clock ?? manualClock();
    this.envelopeDelivery = options.envelopeDelivery ?? 'faithful';
    this.paymentScript = {
      outcome: options.paymentOutcome ?? 'success',
      resolveAfterMs: options.paymentResolveAfterMs ?? 0,
    };
    this.onToolCall = options.onToolCall;
    this.sessionId = `sess_mock_${String(options.seed ?? 'default')}`;

    this.world = new World({
      seed: options.seed ?? 'bawarchi-default-seed',
      clock: this.clock,
      upiWhitelisted: options.upiWhitelisted ?? true,
      couponsWhitelisted: options.couponsWhitelisted ?? false,
      ...(options.userName === undefined ? {} : { userName: options.userName }),
    });
  }

  /** Arm a named scenario. Replaces any previously armed rules. */
  scenario(name: string): this {
    const scenario: Scenario = getScenario(name);
    this.faults.clear();
    this.faults.armAll(scenario.rules);
    this.appliedScenario = name;
    return this;
  }

  /** Arm one ad-hoc rule without disturbing what's already armed. */
  arm(rule: FaultRule): this {
    this.faults.arm(rule);
    return this;
  }

  clearFaults(): this {
    this.faults.clear();
    this.appliedScenario = undefined;
    return this;
  }

  get activeScenario(): string | undefined {
    return this.appliedScenario;
  }

  /** Script the next UPI payment's outcome and how long it takes to resolve. */
  setPaymentOutcome(outcome: Exclude<PaymentStatus, 'pending'>, resolveAfterMs = 0): this {
    this.paymentScript.outcome = outcome;
    this.paymentScript.resolveAfterMs = resolveAfterMs;
    return this;
  }

  private context(domain: MockDomain): ServerContext {
    // The payment script is shared by reference, not copied, so a
    // setPaymentOutcome() call after server() still reaches the handlers.
    const script = this.paymentScript;
    return {
      world: this.world,
      faults: this.faults,
      envelopeDelivery: this.envelopeDelivery,
      domain,
      sessionId: this.sessionId,
      get paymentOutcome() {
        return script.outcome;
      },
      get paymentResolveAfterMs() {
        return script.resolveAfterMs;
      },
      ...(this.onToolCall === undefined ? {} : { onToolCall: this.onToolCall }),
    };
  }

  /** Build an McpServer for one domain, ready to connect to any transport. */
  server(domain: MockDomain): McpServer {
    const server = new McpServer(
      {
        name: `swiggy-mcp-mock-${domain}`,
        version: '0.1.0',
      },
      {
        instructions:
          domain === 'food'
            ? 'Mock Swiggy Food MCP server. Confirm the cart and total with the user before ' +
              'place_food_order — that call places a real order.'
            : 'Mock Swiggy Instamart MCP server. Always confirm the cart and total before checkout.',
      },
    );

    if (domain === 'food') registerFoodTools(server, this.context('food'));
    else registerInstamartTools(server, this.context('instamart'));

    return server;
  }
}

export function createMock(options: MockOptions = {}): MockSwiggy {
  return new MockSwiggy(options);
}

export { systemClock as realClock };
