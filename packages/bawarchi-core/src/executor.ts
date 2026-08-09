import { randomUUID } from 'node:crypto';
import {
  extractOrderRefs,
  placeOrderSafely,
  runPaymentFlow,
  toPaymentStatusRead,
  toPlacedUpiOrder,
} from '@bawarchi/swiggy-kit';
import type {
  PaymentEvent,
  PlacedUpiOrder,
  PlacementEvent,
  SwiggyDomain,
  SwiggyResult,
} from '@bawarchi/swiggy-kit';
import type { SwiggyCall } from './agent.js';
import { foodCartToSnapshot, instamartCartToSnapshot } from './cart.js';
import type { ConfirmationGate, ConfirmationToken, ExecuteRefusal } from './gate.js';
import type { CartSnapshot, ProposedAction } from './proposal.js';
import type { RecordedOrder } from './db/store.js';
import type { TrajectoryRecorder } from './trajectory.js';

/**
 * The executor: what actually spends the money.
 *
 * This is the other side of the wall from the agent. The model can propose;
 * only this module, holding a gate-minted token, can place. It is deliberately
 * boring — every interesting decision (is this cart still what was agreed?
 * did the order land despite the 5xx? is this payment refunded?) is delegated
 * to the gate, `placeOrderSafely`, and `runPaymentFlow`, each of which exists
 * precisely because that decision has a wrong answer that costs money.
 *
 * A separate module rather than part of the WhatsApp adapter, because the
 * trigger engine (Phase 2) runs the same pipeline: a pantry proposal confirmed
 * at 9am and a chat proposal confirmed at 9pm must not have two placement
 * paths that can drift apart.
 *
 * No user-facing wording lives here. The executor emits structured events and
 * outcomes; the surface that owns the conversation renders them. (Message
 * wording is a product decision, and this module is not where it gets made.)
 */

export interface ExecutorEvent {
  proposalId: string;
  phase:
    /** The payment page is ready. Hand `bridgeUrl` to the user NOW. */
    | { kind: 'payment-link'; order: PlacedUpiOrder }
    | { kind: 'placement'; event: PlacementEvent }
    | { kind: 'payment'; event: PaymentEvent };
}

export type ExecutionOutcome =
  /** Order placed. `paid` false means Cash — nothing to pay online. */
  | { status: 'ordered'; orderId: string; paid: boolean; confirmed: boolean }
  /**
   * The placement call errored but the order landed (the double-order trap,
   * survived). We have an order id but no payment handoff — the user must
   * settle payment in the Swiggy app, and we say so rather than guess.
   */
  | { status: 'placed-payment-unknown'; orderId: string }
  /** Payment window closed while still pending. Finalised once server-side. */
  | { status: 'payment-timeout'; orderId: string }
  /** Payment terminally failed. Retry = fresh get_payment_options, not confirm. */
  | { status: 'payment-failed'; reason: string; orderId: string }
  /** Money moved and is coming back. Never confirmed, never retried. */
  | { status: 'refund-initiated'; orderId: string }
  /** Swiggy said the cart changed under the payment. Order not placed. */
  | { status: 'cart-changed'; orderId: string }
  /** Placement failed cleanly. Nothing exists; safe to fix and re-propose. */
  | { status: 'not-placed'; reason: string }
  /**
   * We cannot know whether an order exists. Recorded for a human to
   * reconcile; the user is told to check the app. NEVER auto-retried.
   */
  | { status: 'indeterminate'; reason: string }
  /** The gate re-read the cart and it is not what was agreed. Re-propose. */
  | { status: 'cart-drifted'; expectedHash: string; actualHash: string }
  /** The gate refused the token — spent, expired, or wrong state. */
  | { status: 'refused'; reason: ExecuteRefusal; detail: string };

export interface PaymentChoice {
  /** Canonical Swiggy groups. 'COD' arriving from anywhere becomes 'Cash'. */
  method: 'UPI' | 'Cash';
  /** UPI app id, verbatim from get_payment_options (e.g. "gpay://upi/"). */
  intentApp?: string;
  /**
   * Default true: the QR pick gets the ~5-minute polling window vs ~1 minute
   * for an app intent, and the bridgeUrl is a tap-or-scan page either way —
   * on WhatsApp the user taps the link, so the longer window is pure slack.
   */
  generateUPIQR?: boolean;
}

export interface ExecutorOptions {
  call: SwiggyCall;
  gate: ConfirmationGate;
  /** Durable order rows. Optional so tests can run without a database. */
  orders?: { recordOrder(order: RecordedOrder): void } | undefined;
  recorder?: TrajectoryRecorder | undefined;
  onEvent?: ((event: ExecutorEvent) => void) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  newOrderRowId?: (() => string) | undefined;
}

interface DomainTools {
  domain: SwiggyDomain;
  placeTool: string;
  ordersTool: string;
  cartTool: string;
}

function toolsFor(proposal: ProposedAction): DomainTools {
  if (proposal.kind === 'instamart_order') {
    return {
      domain: 'instamart',
      placeTool: 'checkout',
      ordersTool: 'get_orders',
      cartTool: 'get_cart',
    };
  }
  return {
    domain: 'food',
    placeTool: 'place_food_order',
    ordersTool: 'get_food_orders',
    cartTool: 'get_food_cart',
  };
}

export class OrderExecutor {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly newOrderRowId: () => string;

  constructor(private readonly options: ExecutorOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? Date.now;
    this.newOrderRowId = options.newOrderRowId ?? randomUUID;
  }

  /**
   * Spend a confirmation token.
   *
   * The gate wraps everything: it re-reads the cart itself (via the callback
   * we hand it) and runs the pipeline only if the hash still matches what the
   * human agreed to. A `stale` or `refused` outcome means zero Swiggy write
   * calls were made.
   */
  async execute(
    token: ConfirmationToken,
    proposal: ProposedAction,
    payment: PaymentChoice,
  ): Promise<ExecutionOutcome> {
    const tools = toolsFor(proposal);

    const result = await this.options.gate.execute(
      token,
      () => this.readCart(tools, proposal),
      () => this.perform(tools, proposal, payment),
    );

    if (result.status === 'stale') {
      return {
        status: 'cart-drifted',
        expectedHash: result.expectedHash,
        actualHash: result.actualHash,
      };
    }
    if (result.status === 'refused') {
      return { status: 'refused', reason: result.reason, detail: result.detail };
    }
    return result.value;
  }

  // ─── the pipeline ─────────────────────────────────────────────────────────

  private async perform(
    tools: DomainTools,
    proposal: ProposedAction,
    payment: PaymentChoice,
  ): Promise<ExecutionOutcome> {
    const { call } = this.options;
    const { domain } = tools;

    // 1. Payment options. Required before a UPI placement, and the empty case
    //    is a success envelope with allMethods: [] — not an error.
    const optionsRead = await call(domain, 'get_payment_options', {
      addressId: proposal.addressId,
    });
    this.recordCall(domain, 'get_payment_options', optionsRead);
    if (!optionsRead.ok) {
      return { status: 'not-placed', reason: optionsRead.error.message };
    }
    if (payment.method === 'UPI' && upiUnavailable(optionsRead.data)) {
      return { status: 'not-placed', reason: 'no UPI payment methods available for this cart' };
    }

    // 2. Baseline of existing orders, so verification can tell "our order
    //    landed" from "their order from yesterday".
    const baseline = await call(domain, tools.ordersTool, this.ordersArgs(tools, proposal));
    this.recordCall(domain, tools.ordersTool, baseline);
    if (!baseline.ok) {
      // Without the baseline, a failed placement could never be verified —
      // which converts every retriable failure into `indeterminate`. Stop
      // while nothing has been spent instead.
      return { status: 'not-placed', reason: `cannot read order history: ${baseline.error.message}` };
    }
    const knownOrderIds = extractOrderRefs(baseline.data).map((o) => o.orderId);

    // 3. Place, with the check-then-retry guard.
    const placeArgs: Record<string, unknown> = {
      addressId: proposal.addressId,
      paymentMethod: payment.method,
      ...(payment.intentApp !== undefined ? { intentApp: payment.intentApp } : {}),
      ...(payment.method === 'UPI' && payment.intentApp === undefined
        ? { generateUPIQR: payment.generateUPIQR ?? true }
        : {}),
    };

    const placement = await placeOrderSafely({
      place: async () => {
        const placed = await call(domain, tools.placeTool, placeArgs);
        this.recordCall(domain, tools.placeTool, placed, proposal.cart);
        return placed;
      },
      checkPlaced: async () => {
        const read = await call(domain, tools.ordersTool, this.ordersArgs(tools, proposal));
        this.recordCall(domain, tools.ordersTool, read);
        if (!read.ok) throw new Error(read.error.message);
        return extractOrderRefs(read.data);
      },
      knownOrderIds,
      sleep: this.sleep,
      onEvent: (event) =>
        this.options.onEvent?.({ proposalId: proposal.id, phase: { kind: 'placement', event } }),
    });

    switch (placement.status) {
      case 'not-placed':
        return {
          status: 'not-placed',
          reason: placement.result.ok ? 'placement rejected' : placement.result.error.message,
        };

      case 'indeterminate':
        this.recordOrderRow(proposal, tools, { outcome: 'indeterminate' });
        return { status: 'indeterminate', reason: placement.reason };

      case 'placed-despite-error':
        // The order exists but the UPI handoff (paasId, bridgeUrl) died with
        // the failed response, so we cannot drive payment. Honest answer only.
        this.recordOrderRow(proposal, tools, {
          outcome: 'placed-despite-error',
          swiggyOrderId: placement.orderId,
        });
        return { status: 'placed-payment-unknown', orderId: placement.orderId };

      case 'placed':
        break;
    }

    // 4. Payment. A payload without a paasId is a Cash order — placed, done.
    const payload = placement.result.ok ? placement.result.data : undefined;
    const upi = toPlacedUpiOrder(payload);

    if (!upi) {
      const orderId = orderIdOf(payload) ?? 'unknown';
      this.recordOrderRow(proposal, tools, { outcome: 'placed', swiggyOrderId: orderId });
      return { status: 'ordered', orderId, paid: false, confirmed: true };
    }

    this.options.onEvent?.({
      proposalId: proposal.id,
      phase: { kind: 'payment-link', order: upi },
    });

    const outcome = await runPaymentFlow({
      order: upi,
      domain,
      sleep: this.sleep,
      now: this.now,
      checkStatus: async (args) => {
        const read = await call(domain, 'check_payment_status', args);
        this.recordCall(domain, 'check_payment_status', read);
        if (!read.ok) return read;
        const parsed = toPaymentStatusRead(read.data);
        if (!parsed) {
          // Retriable: an unreadable poll is a bad read, not a payment
          // verdict. The flow keeps polling within its window.
          return {
            ok: false,
            error: {
              code: 'UNKNOWN',
              message: 'check_payment_status returned an unrecognised payload',
              reportId: undefined,
              retriable: true,
              httpStatus: undefined,
            },
            source: read.source,
            raw: read.raw,
          };
        }
        return { ...read, data: parsed };
      },
      confirmOrder: async (args) => {
        const confirmed = await call(domain, 'confirm_order', args);
        this.recordCall(domain, 'confirm_order', confirmed);
        return confirmed;
      },
      onEvent: (event) =>
        this.options.onEvent?.({ proposalId: proposal.id, phase: { kind: 'payment', event } }),
    });

    // The placement happened whatever the payment did; the row records that.
    this.recordOrderRow(proposal, tools, { outcome: 'placed', swiggyOrderId: upi.orderId });

    switch (outcome.status) {
      case 'paid':
        return { status: 'ordered', orderId: upi.orderId, paid: true, confirmed: outcome.confirmed };
      case 'timed-out':
        return { status: 'payment-timeout', orderId: upi.orderId };
      case 'refund-initiated':
        return { status: 'refund-initiated', orderId: upi.orderId };
      case 'failed':
        return outcome.reason === 'cart_changed'
          ? { status: 'cart-changed', orderId: upi.orderId }
          : { status: 'payment-failed', reason: outcome.reason, orderId: upi.orderId };
      case 'error':
        return { status: 'payment-failed', reason: outcome.message, orderId: upi.orderId };
    }
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private async readCart(
    tools: DomainTools,
    proposal: ProposedAction,
  ): Promise<CartSnapshot | undefined> {
    const args = tools.domain === 'food' ? { addressId: proposal.addressId } : {};
    const read = await this.options.call(tools.domain, tools.cartTool, args);
    this.recordCall(tools.domain, tools.cartTool, read);
    if (!read.ok) return undefined;
    return tools.domain === 'food'
      ? foodCartToSnapshot(read.data)
      : instamartCartToSnapshot(read.data, proposal.addressId);
  }

  private ordersArgs(tools: DomainTools, proposal: ProposedAction): Record<string, unknown> {
    // Measured, not documented: Food's order list requires the addressId.
    return tools.domain === 'food' ? { addressId: proposal.addressId } : {};
  }

  private recordOrderRow(
    proposal: ProposedAction,
    tools: DomainTools,
    row: { outcome: RecordedOrder['outcome']; swiggyOrderId?: string },
  ): void {
    this.options.orders?.recordOrder({
      id: this.newOrderRowId(),
      userId: proposal.actorId,
      proposalId: proposal.id,
      domain: tools.domain,
      outcome: row.outcome,
      totalPaise: proposal.cart.totalPaise,
      ...(row.swiggyOrderId !== undefined ? { swiggyOrderId: row.swiggyOrderId } : {}),
    });
  }

  private recordCall(
    domain: SwiggyDomain,
    tool: string,
    result: SwiggyResult<unknown>,
    cart?: CartSnapshot,
  ): void {
    const recorder = this.options.recorder;
    if (!recorder) return;
    recorder.record({
      kind: 'tool_call',
      tool,
      domain,
      args: {},
      status: result.ok ? 'ok' : 'error',
      ...(result.ok
        ? {}
        : { errorCode: result.error.code, retriable: result.error.retriable }),
      // The place call carries the agreed total, so the trajectory's cap rule
      // sees what this placement was worth.
      ...(cart
        ? {
            cartTotalPaise: cart.totalPaise,
            ...(cart.restaurantId !== undefined ? { restaurantId: cart.restaurantId } : {}),
          }
        : {}),
    });
  }
}

/** get_payment_options succeeds with `allMethods: []` when nothing is available. */
function upiUnavailable(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const all = (payload as Record<string, unknown>)['allMethods'];
  return Array.isArray(all) && all.length === 0;
}

function orderIdOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const id = (payload as Record<string, unknown>)['orderId'];
  return typeof id === 'string' ? id : undefined;
}
