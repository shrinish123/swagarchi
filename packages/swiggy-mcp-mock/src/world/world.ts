import type { Clock } from '../clock.js';
import type { Rng } from '../rng.js';
import { createRng } from '../rng.js';
import type {
  Address,
  FoodCart,
  FoodCoupon,
  InstamartCart,
  Order,
  PaymentMethod,
  PaymentStatus,
  PaymentTransaction,
  Product,
  Restaurant,
  RestaurantMenu,
} from '../types.js';
import { SEED_ADDRESSES } from './seed-addresses.js';
import { SEED_FOOD_COUPONS, SEED_MENUS, SEED_RESTAURANTS } from './seed-food.js';
import { SEED_GO_TO_SPIN_IDS, SEED_PRODUCTS } from './seed-instamart.js';

/** Documented ceilings. Both are enforced by the real servers. */
export const FOOD_CART_CAP_INR = 1000;
export const INSTAMART_MIN_ORDER_INR = 99;

/** Carts expire; the docs tell clients to expect CART_EXPIRED after a walk-away. */
export const CART_TTL_MS = 30 * 60 * 1000;

export interface WorldOptions {
  seed: number | string;
  /** Prefixed onto every addressLine, exactly as production does. */
  userName?: string;
  clock: Clock;
  /**
   * UPI whitelisting changes `get_food_cart`'s response shape: whitelisted
   * users get a bare `data`, non-whitelisted get `availablePaymentMethods` +
   * `paymentOptions` inline. Both shapes must be exercisable.
   */
  upiWhitelisted: boolean;
  /** Instamart coupon tools are gated to whitelisted accounts. */
  couponsWhitelisted: boolean;
}

/**
 * The mutable world behind all three servers. Carts are per-domain (a Food cart
 * never touches an Instamart cart) but orders and payments share one registry,
 * mirroring how one OAuth session spans all three servers.
 */
export class World {
  readonly rng: Rng;
  readonly clock: Clock;
  readonly upiWhitelisted: boolean;
  readonly couponsWhitelisted: boolean;
  readonly userName: string;

  readonly addresses: Address[];
  readonly restaurants: Restaurant[];
  readonly menus: Record<string, RestaurantMenu>;
  readonly foodCoupons: FoodCoupon[];
  readonly products: Product[];

  foodCart: FoodCart;
  instamartCart: InstamartCart;

  private readonly orders = new Map<string, Order>();
  private readonly payments = new Map<string, PaymentTransaction>();
  private orderSeq = 0;

  /**
   * SKUs the caller has *seen* in a search response. The stock-out fault flips
   * one of these to zero, which is what makes it a read-then-write race rather
   * than an arbitrary error.
   */
  readonly seenSpinIds = new Set<string>();

  constructor(opts: WorldOptions) {
    this.rng = createRng(opts.seed);
    this.clock = opts.clock;
    this.upiWhitelisted = opts.upiWhitelisted;
    this.couponsWhitelisted = opts.couponsWhitelisted;
    this.userName = opts.userName ?? 'Test User';

    // Deep copies: a test that mutates stock must not leak into the next test.
    this.addresses = structuredClone(SEED_ADDRESSES);
    this.restaurants = structuredClone(SEED_RESTAURANTS);
    this.menus = structuredClone(SEED_MENUS);
    this.foodCoupons = structuredClone(SEED_FOOD_COUPONS);
    this.products = structuredClone(SEED_PRODUCTS);

    this.foodCart = this.emptyFoodCart();
    this.instamartCart = this.emptyInstamartCart();
  }

  // ─── Carts ────────────────────────────────────────────────────────────────

  emptyFoodCart(): FoodCart {
    return {
      restaurantId: null,
      restaurantName: null,
      lines: [],
      couponCode: null,
      couponDiscount: 0,
      createdAt: this.clock.now(),
      expiresAt: this.clock.now() + CART_TTL_MS,
      cartId: null,
    };
  }

  emptyInstamartCart(): InstamartCart {
    return {
      addressId: null,
      lines: [],
      couponCode: null,
      couponDiscount: 0,
      createdAt: this.clock.now(),
      expiresAt: this.clock.now() + CART_TTL_MS,
    };
  }

  isFoodCartExpired(): boolean {
    return this.foodCart.lines.length > 0 && this.clock.now() > this.foodCart.expiresAt;
  }

  isInstamartCartExpired(): boolean {
    return this.instamartCart.lines.length > 0 && this.clock.now() > this.instamartCart.expiresAt;
  }

  foodCartSubtotal(): number {
    return this.foodCart.lines.reduce((sum, l) => sum + l.lineTotal, 0);
  }

  instamartCartSubtotal(): number {
    return this.instamartCart.lines.reduce((sum, l) => sum + l.lineTotal, 0);
  }

  /**
   * Food bill. Delivery and GST are derived, not stored, so the total can never
   * drift from the lines — the drift is exactly what a client's cart-hash would
   * catch, so the mock must not fake it.
   */
  foodBill(): {
    subtotal: number;
    deliveryFee: number;
    taxes: number;
    discount: number;
    total: number;
  } {
    const subtotal = this.foodCartSubtotal();
    const deliveryFee = subtotal === 0 ? 0 : subtotal >= 499 ? 0 : 39;
    const taxes = Math.round(subtotal * 0.05);
    const discount = this.foodCart.couponDiscount;
    return {
      subtotal,
      deliveryFee,
      taxes,
      discount,
      total: Math.max(0, subtotal + deliveryFee + taxes - discount),
    };
  }

  instamartBill(): {
    subtotal: number;
    deliveryFee: number;
    handlingFee: number;
    discount: number;
    total: number;
  } {
    const subtotal = this.instamartCartSubtotal();
    const deliveryFee = subtotal === 0 ? 0 : subtotal >= 199 ? 0 : 25;
    const handlingFee = subtotal === 0 ? 0 : 9;
    const discount = this.instamartCart.couponDiscount;
    return {
      subtotal,
      deliveryFee,
      handlingFee,
      discount,
      total: Math.max(0, subtotal + deliveryFee + handlingFee - discount),
    };
  }

  // ─── Lookups ──────────────────────────────────────────────────────────────

  findAddress(addressId: string): Address | undefined {
    return this.addresses.find((a) => a.id === addressId);
  }

  findRestaurant(restaurantId: string): Restaurant | undefined {
    return this.restaurants.find((r) => r.id === restaurantId);
  }

  findProductBySpinId(spinId: string): { product: Product; variationIndex: number } | undefined {
    for (const product of this.products) {
      const variationIndex = product.variations.findIndex((v) => v.spinId === spinId);
      if (variationIndex >= 0) return { product, variationIndex };
    }
    return undefined;
  }

  goToProducts(): Product[] {
    const out: Product[] = [];
    for (const spinId of SEED_GO_TO_SPIN_IDS) {
      const hit = this.findProductBySpinId(spinId);
      if (hit && !out.includes(hit.product)) out.push(hit.product);
    }
    return out;
  }

  // ─── Orders ───────────────────────────────────────────────────────────────

  nextOrderId(): string {
    this.orderSeq += 1;
    // Swiggy order ids are numeric strings; keep the shape so client-side
    // parsing assumptions get exercised.
    return String(2_410_000_000_000 + this.orderSeq);
  }

  recordOrder(order: Order): void {
    this.orders.set(order.orderId, order);
  }

  getOrder(orderId: string): Order | undefined {
    return this.orders.get(orderId);
  }

  /** Newest first, as the order-history tools return them. */
  listOrders(domain: Order['domain'], limit = 10): Order[] {
    return [...this.orders.values()]
      .filter((o) => o.domain === domain)
      .sort((a, b) => b.placedAt - a.placedAt)
      .slice(0, limit);
  }

  // ─── Payments ─────────────────────────────────────────────────────────────

  /**
   * Create a UPI transaction with a scripted outcome. `resolveAfterMs` is when
   * the outcome becomes visible to `check_payment_status`; before that the
   * status reads `pending`, so a client that doesn't poll gently sees exactly
   * what it would in production.
   */
  createPayment(args: {
    orderId: string;
    domain: Order['domain'];
    amount: number;
    isQrFlow: boolean;
    intentApp: string | null;
    outcome: Exclude<PaymentStatus, 'pending'>;
    resolveAfterMs: number;
  }): PaymentTransaction {
    const paasId = `PAAS_TXN_${String(this.rng.int(10_000, 99_999))}`;
    const transactionId = `TXN${String(this.rng.int(100_000_000, 999_999_999))}`;
    // Scan-QR gets the longer window (~5 min); an app intent gets ~1 min.
    const maxTimeToPollForInMs = args.isQrFlow ? 300_000 : 60_000;
    const txn: PaymentTransaction = {
      paasId,
      orderId: args.orderId,
      domain: args.domain,
      transactionId,
      amount: args.amount,
      isQrFlow: args.isQrFlow,
      intentApp: args.intentApp,
      upiIntentUrl: `upi://pay?pa=swiggy@icici&pn=Swiggy&tr=${transactionId}&am=${args.amount}&cu=INR`,
      // The opaque scan-or-tap page. Both the app-intent and QR picks resolve
      // to the same link, which is why headless clients read data.bridgeUrl
      // instead of parsing the message.
      bridgeUrl: `https://mcp.swiggy.com/pay/bridge/${paasId}`,
      pollingIntervalInMs: 5000,
      maxTimeToPollForInMs,
      createdAt: this.clock.now(),
      outcome: args.outcome,
      resolvesAt: this.clock.now() + args.resolveAfterMs,
      confirmed: false,
      pollCount: 0,
    };
    this.payments.set(paasId, txn);
    return txn;
  }

  getPayment(paasId: string): PaymentTransaction | undefined {
    return this.payments.get(paasId);
  }

  findPaymentByOrderId(orderId: string): PaymentTransaction | undefined {
    return [...this.payments.values()].find((p) => p.orderId === orderId);
  }

  /** Current visible status: `pending` until the scripted resolution time. */
  paymentStatus(txn: PaymentTransaction): PaymentStatus {
    return this.clock.now() >= txn.resolvesAt ? txn.outcome : 'pending';
  }

  isTerminal(status: PaymentStatus): boolean {
    return status !== 'pending';
  }

  isTerminalSuccess(status: PaymentStatus): boolean {
    return status === 'success' || status === 'paid';
  }

  /**
   * Finalize a PENDING_PAYMENT order. Idempotent, as `confirm_order` promises.
   * A success places the order; a failure/timeout moves it out of
   * PENDING_PAYMENT so it never lingers. A refund-initiated payment is never
   * placed.
   */
  confirmOrder(orderId: string): { order: Order | undefined; alreadyConfirmed: boolean } {
    const order = this.orders.get(orderId);
    if (!order) return { order: undefined, alreadyConfirmed: false };

    const txn = this.findPaymentByOrderId(orderId);
    if (!txn) return { order, alreadyConfirmed: order.status !== 'PENDING_PAYMENT' };

    if (txn.confirmed || order.status !== 'PENDING_PAYMENT') {
      return { order, alreadyConfirmed: true };
    }

    const status = this.paymentStatus(txn);
    if (status === 'refund-initiated') {
      // Never placed — the refund is already in flight on the payment side.
      order.status = 'FAILED';
    } else if (this.isTerminalSuccess(status)) {
      order.status = 'CONFIRMED';
    } else {
      // FAILED, CANCELLED, cart_changed, or the polling-cap timeout while
      // still pending: finalize the other way rather than leaving it hanging.
      order.status = status === 'cancelled' ? 'CANCELLED' : 'FAILED';
    }
    txn.confirmed = true;
    return { order, alreadyConfirmed: false };
  }

  /** Payment method a place-order call resolves to when the caller omits one. */
  defaultPaymentMethod(): PaymentMethod {
    return 'Cash';
  }
}
