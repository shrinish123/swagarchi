/** Domain types for the seeded world. Shapes mirror the documented payloads. */

export type Domain = 'food' | 'instamart' | 'dineout';

// ─── Addresses (shared by Food + Instamart) ──────────────────────────────────

export interface Address {
  id: string;
  label: string;
  /** Human-readable line shown to the user. */
  displayText: string;
  area: string;
  city: string;
  pincode: string;
  /**
   * Coordinates are held server-side but deliberately NOT returned by
   * `get_addresses` (privacy). They surface only in place-order responses,
   * which is where `confirm_order` is told to echo them from.
   */
  lat: number;
  lng: number;
  /** Instamart serviceability — drives ADDRESS_NOT_SERVICEABLE. */
  instamartServiceable: boolean;
  lastOrderedAt: number;
}

// ─── Food catalogue ─────────────────────────────────────────────────────────

export type AvailabilityStatus = 'OPEN' | 'CLOSED' | 'UNAVAILABLE';

export interface Restaurant {
  id: string;
  name: string;
  cuisines: string[];
  rating: number;
  ratingCount: number;
  costForTwo: number;
  availabilityStatus: AvailabilityStatus;
  distanceKm: number;
  deliveryTimeMins: number;
  area: string;
  isVeg: boolean;
  /** Cheapest item price, used for "starting at" copy. */
  minItemPrice: number;
  /** Promo line production returns on every search result. */
  offer: string;
}

/** Legacy variant format. An item has EITHER this or `variantsV2`, never both. */
export interface LegacyVariationGroup {
  groupId: string;
  name: string;
  variations: Array<{
    id: string;
    name: string;
    price: number;
    default: boolean;
    inStock: boolean;
  }>;
}

/** Newer variant format. Mutually exclusive with `variations`. */
export interface VariantV2Group {
  groupId: string;
  name: string;
  variations: Array<{
    id: string;
    name: string;
    price: number;
    /** v2 carries the default flag as 0/1, not a boolean — a real trap. */
    isDefault: 0 | 1;
    inStock: boolean;
  }>;
}

export interface Addon {
  groupId: string;
  groupName: string;
  choices: Array<{ id: string; name: string; price: number; inStock: boolean }>;
  /**
   * Some addon groups only apply to specific variant selections. The cart's
   * `valid_addons` is the only way a client learns which ones actually apply.
   */
  onlyForVariationIds?: string[];
}

export interface MenuItem {
  id: string;
  name: string;
  description: string;
  price: number;
  isVeg: boolean;
  category: string;
  rating?: number;
  hasVariants: boolean;
  hasAddons: boolean;
  /** Present iff the item uses the legacy format. */
  variations?: LegacyVariationGroup[];
  /** Present iff the item uses the v2 format. */
  variantsV2?: VariantV2Group[];
  addons: Addon[];
  inStock: boolean;
}

export interface RestaurantMenu {
  restaurantId: string;
  categories: Array<{ name: string; itemIds: string[] }>;
  items: Record<string, MenuItem>;
}

// ─── Food cart ──────────────────────────────────────────────────────────────

export interface FoodCartLine {
  lineId: string;
  itemId: string;
  name: string;
  quantity: number;
  basePrice: number;
  /** Selected variant ids, whichever format the item uses. */
  selectedVariationIds: string[];
  selectedAddonIds: string[];
  /** Addon ids actually valid for this line's variant selection. */
  validAddonIds: string[];
  lineTotal: number;
}

export interface FoodCart {
  restaurantId: string | null;
  restaurantName: string | null;
  lines: FoodCartLine[];
  couponCode: string | null;
  couponDiscount: number;
  /** Wall-clock ms at which the cart goes stale → CART_EXPIRED. */
  expiresAt: number;
  createdAt: number;
  cartId: string | null;
}

export interface FoodCoupon {
  code: string;
  title: string;
  description: string;
  minCartValue: number;
  discountPct: number;
  maxDiscount: number;
  requiresOnlinePayment: boolean;
}

// ─── Instamart catalogue ────────────────────────────────────────────────────

export interface ProductVariation {
  spinId: string;
  skuId: string;
  /** e.g. "500 g", "1 L", "6 pieces" */
  quantityDescription: string;
  price: number;
  mrp: number;
  inStock: boolean;
  /** Units on hand — a stock-out fault sets this to 0 between search and cart. */
  stockCount: number;
  /** e.g. "6/100 ml" — production computes and returns this. */
  unitLevelPrice: string;
}

export interface Product {
  productId: string;
  name: string;
  brand: string;
  category: string;
  available: boolean;
  variations: ProductVariation[];
}

export interface InstamartCartLine {
  spinId: string;
  skuId: string;
  name: string;
  quantityDescription: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface InstamartCart {
  /** Instamart carts bind to an address; switching risks stock/serviceability. */
  addressId: string | null;
  lines: InstamartCartLine[];
  couponCode: string | null;
  couponDiscount: number;
  expiresAt: number;
  createdAt: number;
}

// ─── Orders ─────────────────────────────────────────────────────────────────

export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'CONFIRMED'
  | 'PLACED'
  | 'FAILED'
  | 'CANCELLED'
  | 'DELIVERED';

export type PaymentMethod = 'UPI' | 'Cash';

export interface OrderItemSnapshot {
  name: string;
  quantity: number;
  price: number;
}

export interface Order {
  orderId: string;
  domain: Domain;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  items: OrderItemSnapshot[];
  totalAmount: number;
  addressId: string;
  lat: number;
  lng: number;
  restaurantId?: string;
  restaurantName?: string;
  restaurantAddress?: string;
  deliveryAddress?: string;
  cartId?: string | null;
  placedAt: number;
  estimatedDeliveryMins: number;
  /** Set for UPI orders; links to the payment transaction. */
  paasId?: string;
  noteToRestaurant?: string;
}

// ─── Payments ───────────────────────────────────────────────────────────────

/**
 * Payment statuses exactly as `check_payment_status` reports them (lowercase,
 * hyphenated) — distinct from `OrderStatus`.
 */
export type PaymentStatus =
  | 'pending'
  | 'success'
  | 'paid'
  | 'failed'
  | 'cancelled'
  | 'cart_changed'
  | 'refund-initiated';

export interface PaymentTransaction {
  paasId: string;
  orderId: string;
  domain: Domain;
  transactionId: string;
  amount: number;
  isQrFlow: boolean;
  intentApp: string | null;
  upiIntentUrl: string;
  bridgeUrl: string;
  pollingIntervalInMs: number;
  maxTimeToPollForInMs: number;
  createdAt: number;
  /**
   * The scripted outcome and when it becomes visible. Until `resolvesAt` the
   * status reads `pending`; after it, `outcome`.
   */
  outcome: Exclude<PaymentStatus, 'pending'>;
  resolvesAt: number;
  /** Set once `confirm_order` (or the server-side auto-confirm) has run. */
  confirmed: boolean;
  /** Number of times check_payment_status was called — asserted by tests. */
  pollCount: number;
}
