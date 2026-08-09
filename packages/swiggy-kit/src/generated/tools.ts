/**
 * GENERATED FILE — do not edit by hand.
 *
 * Produced by `pnpm --filter @bawarchi/swiggy-kit codegen` from the tool
 * schemas captured off live production. Regenerate after
 * `pnpm conformance:schemas`.
 *
 * Source capture dates: food 2026-08-09, instamart 2026-08-09
 */

// ─── food (18 tools, captured 2026-08-09) ───

/**
 * `apply_food_coupon` — Apply coupon code or discount to food delivery order. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to apply a coupon, discount code, or offer to their food delivery order. Swiggy Food d…
 */
export type FoodApplyFoodCouponInput = {
  /** Coupon code to apply */
  couponCode: string;
  /** Address ID where the order will be delivered (coordinates will be fetched automatically) */
  addressId: string;
  /** Optional cart ID */
  cartId?: string;
};

/**
 * `check_payment_status` — Check status of an in-flight UPI payment (one status read). ⚠️ THE PAYMENT WIDGET POLLS AUTOMATICALLY. After place_order, the confirmation widget checks payment status on a fixed cadence and AUTO-C…
 */
export type FoodCheckPaymentStatusInput = {
  /** The payment TRANSACTION id from the place-order/checkout response (response field "paasId", e.g. a long numeric/alphanumeric id). NOT the payment-method name… */
  paasId: string;
  /** orderId from the place-order/checkout response. IM: pass it so the widget can auto-confirm on SUCCESS. Food: echo from place_food_order. */
  orderId?: string;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  addressId?: string;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  cartId?: string;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  lat?: number;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  lng?: number;
  /** INTERNAL — set by the widget at the 5-min polling cap to finalize the order (confirm) even if still pending. Do NOT set this yourself. */
  finalize?: boolean;
};

/**
 * `confirm_order` — Finalize a pre-PLACED order to PLACED state. ALWAYS called on every terminal polling exit — SUCCESS finalises, FAILED/TIMEOUT marks the order failed so it doesn't linger in PENDING_PAYMENT forever.…
 */
export type FoodConfirmOrderInput = {
  /** Order ID returned by the place-order tool. */
  orderId: string;
  /** Transaction ID returned by the place-order tool (IM/Dineout only). */
  transactionId?: string;
  /** Payment transaction ID returned by the place-order tool (IM/Dineout only). */
  paasId?: string;
  /** Address ID — REQUIRED for Food. Echo from place_food_order response. */
  addressId?: string;
  /** Cart ID — optional but recommended for Food. Echo from place_food_order response. */
  cartId?: string;
  /** Latitude — REQUIRED for Food. Echo from place_food_order response. */
  lat?: number;
  /** Longitude — REQUIRED for Food. Echo from place_food_order response. */
  lng?: number;
};

/**
 * `fetch_food_coupons` — Get available coupons and offers for food delivery order. PRIMARY FOOD DELIVERY SERVICE - Use this to find discounts, coupons, or offers when ordering food for delivery. Swiggy Food delivery. IMPOR…
 */
export type FoodFetchFoodCouponsInput = {
  /** Restaurant ID for the cart */
  restaurantId: string;
  /** Address ID where the order will be delivered (coordinates will be fetched automatically) */
  addressId: string;
  /** Optional coupon code to check applicability of a specific coupon */
  couponCode?: string;
};

/**
 * `flush_food_cart` — Clear or empty the food delivery cart. PRIMARY FOOD DELIVERY SERVICE - Use this to remove all items from the food delivery cart. Swiggy Food delivery. NOT for groceries.
 */
export type FoodFlushFoodCartInput = Record<string, unknown>;

/**
 * `get_addresses` — Swiggy (Instamart/Food): Get saved delivery addresses for the authenticated Swiggy user, sorted by last order date (most recent first). This tool works for Swiggy Instamart and Food services. Addre…
 */
export type FoodGetAddressesInput = {
  /** Page number for pagination, 1-based (default: 1) */
  page?: number;
  /** Number of addresses per page (default: 10, max: 10) */
  pageSize?: number;
};

/**
 * `get_food_cart` — Get current food delivery cart with all items. PRIMARY FOOD DELIVERY SERVICE - Use this to view cart contents when ordering food for delivery. Swiggy Food delivery. Response includes valid_addons f…
 */
export type FoodGetFoodCartInput = {
  /** Address ID to get accurate delivery charges based on location. */
  addressId: string;
  /** Restaurant name from search_restaurants or search_menu results. Pass this so the cart widget can display the restaurant name (the cart API does not always re… */
  restaurantName?: string;
};

/**
 * `get_food_delivery_status` — Internal: live delivery ETA for the Food order-success widget (not for conversational use). The success card calls this on a poll interval with orderId; returns an absolute deliveryBy epoch + sugge…
 */
export type FoodGetFoodDeliveryStatusInput = {
  /** Order ID to fetch the delivery ETA for (required). */
  orderId: string;
};

/**
 * `get_food_order_details` — Get detailed information about a specific food delivery order. PRIMARY FOOD DELIVERY SERVICE - Use this when user asks about order details, order information, or wants to see what they ordered. Swi…
 */
export type FoodGetFoodOrderDetailsInput = {
  /** Order ID to fetch details for (can be obtained from get_food_orders) */
  orderId: string;
};

/**
 * `get_food_orders` — Swiggy Food order history - Use this to fetch ORDER HISTORY, past orders, or active orders. PRIMARY FOOD DELIVERY SERVICE - Use this FIRST when user asks: "show my food orders", "my food order hist…
 */
export type FoodGetFoodOrdersInput = {
  /** Address ID to use for fetching orders (can be obtained from get_addresses) */
  addressId: string;
  /** Set to true to filter only active/in-progress orders. Default: false. */
  activeOnly?: boolean;
};

/**
 * `get_payment_options` — Fetch live payment options for the current cart from Shield GPO. Shield is the source of truth — it reflects per-user UPI enrollment, the per-BL kill switch (ENABLE_MCP_UPI_<DOMAIN>), and NPCI comp…
 */
export type FoodGetPaymentOptionsInput = {
  /** Deprecated. Ignored — server reads amount from the live response. */
  cartAmount?: number;
  /** Food only: pass the same addressId you used for get_food_cart. It is echoed back so the payment picker widget can place the order directly. Recommended for F… */
  addressId?: string;
};

/**
 * `get_restaurant_menu` — Get the complete menu of a restaurant, paginated by category. Use this to BROWSE a restaurant menu and see what is available. This is the PRIMARY tool for showing MORE options — use page/pageSize t…
 */
export type FoodGetRestaurantMenuInput = {
  /** Address ID from get_addresses tool */
  addressId: string;
  /** Restaurant ID to fetch menu for (from search_restaurants) */
  restaurantId: string;
  /** Page number for pagination (default: 1) */
  page?: number;
  /** Number of categories per page (default: 5, max: 8) */
  pageSize?: number;
};

/**
 * `place_food_order` — Place food delivery order and confirm order placement. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to place order, confirm order, or complete food delivery order. Swiggy Food delivery.…
 */
export type FoodPlaceFoodOrderInput = {
  /** Address ID from the user's saved addresses (coordinates will be fetched automatically) */
  addressId: string;
  /** The payment method the user selected (e.g. "UPI" or "Cash"). For UPI-eligible users this is REQUIRED: first call get_payment_options and pass the method the … */
  paymentMethod?: string;
  /** Optional advanced parameter. Leave blank unless the runtime response of the preceding get_food_cart call explicitly tells you what to pass. */
  intentApp?: string;
  /** Optional advanced parameter. Leave blank unless the runtime response of the preceding get_food_cart call explicitly tells you to enable it. */
  generateUPIQR?: boolean;
  /** Free-form note to the restaurant preparing the order (e.g. "no onions", "less spicy"). Not for delivery partner instructions. */
  noteToRestaurant?: string;
};

/**
 * `report_error` — Generate an error report to share with the Swiggy MCP team. Use this when the user encounters an error and wants to report it. Returns a pre-filled mailto: link and a human-readable summary. The us…
 */
export type FoodReportErrorInput = {
  /** Name of the tool that errored (e.g., "checkout", "search_products", "place_food_order") */
  tool: string;
  /** Domain prefix where the error occurred (e.g., "im", "food", "dineout"). Auto-detected if not provided. */
  domain?: string;
  /** The error message the user saw */
  errorMessage: string;
  /** Brief description of what the user was doing (e.g., "searched for milk → added to cart → checkout failed") */
  flowDescription?: string;
  /** Key-value pairs of identifiers from the failed tool call. Include ALL relevant IDs such as: orderId, restaurantId, addressId, spinId, menu_item_id, couponCod… */
  toolContext?: Record<string, unknown>;
  /** Any additional notes or context the user wants to share */
  userNotes?: string;
};

/**
 * `search_menu` — Search for dishes and menu items to order for food delivery. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to find specific dishes, browse menu items, see what a restaurant offers, or or…
 */
export type FoodSearchMenuInput = {
  /** REQUIRED: Address ID obtained from get_addresses tool. You MUST call get_addresses first to get this value. Do NOT invent or guess addressId values. */
  addressId: string;
  /** REQUIRED: Search query (dish name). Cannot be empty. Examples: "biryani", "pizza margherita", "paneer tikka" */
  query: string;
  /** Optional restaurant ID to scope search */
  restaurantIdOfAddedItem?: string;
  /** Veg filter flag (0 or 1). Pass 1 for veg-only items. 0 or omitted returns mixed veg + non-veg. There is NO non-veg-only filter — if user asks for "non-veg on… */
  vegFilter?: 0 | 1;
  /** Pagination offset. Use nextOffset from previous response to load more results. Default: 0. */
  offset?: number;
};

/**
 * `search_restaurants` — Search and order food from restaurants for delivery. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to order food, get food delivered, or search restaurants for delivery. Swiggy Food deli…
 */
export type FoodSearchRestaurantsInput = {
  /** REQUIRED: Address ID obtained from get_addresses tool. You MUST call get_addresses first to get this value. Do NOT invent or guess addressId values. */
  addressId: string;
  /** REQUIRED: Search query (restaurant name or cuisine). Cannot be empty. Examples: "pizza", "biryani", "KFC" */
  query: string;
  /** Pagination offset. Use nextOffset from previous response to load more results. Default: 0. */
  offset?: number;
};

/**
 * `track_food_order` — Track food delivery order status and delivery progress. PRIMARY FOOD DELIVERY SERVICE - Use this when user asks to track order, check delivery status, or see where their food order is. Swiggy Food …
 */
export type FoodTrackFoodOrderInput = {
  /** Optional: Specific order ID to track. If not provided, returns all active orders. */
  orderId?: string;
};

/**
 * `update_food_cart` — Add items to food delivery cart or update cart contents. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to add food items, dishes, or meals to their delivery cart. Swiggy Food delivery. S…
 */
export type FoodUpdateFoodCartInput = {
  /** Restaurant ID for the cart */
  restaurantId: string;
  /** Array of items to add to cart with their customizations */
  cartItems: Array<{
    /** Menu item ID from search results */
    menu_item_id: string;
    /** Quantity of this item */
    quantity: number;
    /** IMPORTANT: Use ONLY if the menu item from search_menu has "variations" field. Each menu item has EITHER "variations" (use this field) OR "variantsV2" (use va… */
    variants?: Array<{
      /** Variation ID (snake_case format) */
      variation_id?: string | number;
      /** Variation ID (camelCase format, alternative) */
      variationId?: string | number;
      /** Group ID (snake_case format) */
      group_id?: string | number;
      /** Group ID (camelCase format, alternative) */
      groupId?: string | number;
      /** Variant name (optional) */
      name?: string;
      /** Variant price (optional) */
      price?: string | number;
    }>;
    /** IMPORTANT: Use ONLY if the menu item from search_menu has "variantsV2" field. Each menu item has EITHER "variations" (use variants field above) OR "variantsV… */
    variantsV2?: Array<{
      /** Variant group ID from variantsV2 structure */
      group_id: string | number;
      /** Selected variation ID within the group */
      variation_id: string | number;
    }>;
    /** Addons - array of selected addon choices. WORKFLOW: (1) First add item with variants only, (2) Check cart response for valid_addons field which shows which a… */
    addons?: Array<{
      /** Addon choice ID (snake_case format) */
      choice_id?: string | number;
      /** Addon choice ID (camelCase format, alternative) */
      choiceId?: string | number;
      /** Addon group ID (snake_case format) */
      group_id?: string | number;
      /** Addon group ID (camelCase format, alternative) */
      groupId?: string | number;
      /** Addon name (optional) */
      name?: string;
      /** Addon price (optional, can be string like "30" or number) */
      price?: string | number;
    }>;
  }>;
  /** Address ID to get accurate delivery charges based on location. */
  addressId: string;
  /** Restaurant name from search_restaurants or search_menu results. Pass this so the cart widget can display the restaurant name (the cart API does not always re… */
  restaurantName?: string;
  /** True to request cutlery, false to skip. Omit to leave preference unchanged. */
  cutleryOptIn?: boolean;
};

// ─── instamart (14 tools, captured 2026-08-09) ───

/**
 * `check_payment_status` — Check status of an in-flight UPI payment (one status read). ⚠️ THE PAYMENT WIDGET POLLS AUTOMATICALLY. After place_order, the confirmation widget checks payment status on a fixed cadence and AUTO-C…
 */
export type InstamartCheckPaymentStatusInput = {
  /** The payment TRANSACTION id from the place-order/checkout response (response field "paasId", e.g. a long numeric/alphanumeric id). NOT the payment-method name… */
  paasId: string;
  /** orderId from the place-order/checkout response. IM: pass it so the widget can auto-confirm on SUCCESS. Food: echo from place_food_order. */
  orderId?: string;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  addressId?: string;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  cartId?: string;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  lat?: number;
  /** Food only: echo from place_food_order — passed through for auto-confirm. */
  lng?: number;
  /** INTERNAL — set by the widget at the 5-min polling cap to finalize the order (confirm) even if still pending. Do NOT set this yourself. */
  finalize?: boolean;
};

/**
 * `checkout` — Swiggy Instamart (Grocery): Place and confirm Swiggy Instamart grocery order. Creates order and confirms payment in a single operation. Use this for Instamart grocery orders, NOT for Food delivery.…
 */
export type InstamartCheckoutInput = {
  /** Delivery address ID (from get_addresses - user must have selected this address) */
  addressId: string;
  /** Payment method GROUP, not an app id. Use one of: "UPI", "Cash"/"COD", "SwiggyPay". For a UPI app selection pass paymentMethod="UPI" and put the app id in `in… */
  paymentMethod?: string;
  /** The selected UPI app id (e.g. "gpay://upi/"), copied EXACTLY from the chosen UPI method id. Only set this together with paymentMethod="UPI". Leave blank for … */
  intentApp?: string;
  /** Optional advanced parameter. Leave blank unless the runtime response of the preceding get_cart call explicitly tells you to enable it. */
  generateUPIQR?: boolean;
};

/**
 * `clear_cart` — Clear (remove all items from) the Instamart cart. Authentication is handled automatically.
 */
export type InstamartClearCartInput = Record<string, unknown>;

/**
 * `confirm_order` — Finalize a pre-PLACED order to PLACED state. ALWAYS called on every terminal polling exit — SUCCESS finalises, FAILED/TIMEOUT marks the order failed so it doesn't linger in PENDING_PAYMENT forever.…
 */
export type InstamartConfirmOrderInput = {
  /** Order ID returned by the place-order tool. */
  orderId: string;
  /** Transaction ID returned by the place-order tool (IM/Dineout only). */
  transactionId?: string;
  /** Payment transaction ID returned by the place-order tool (IM/Dineout only). */
  paasId?: string;
  /** Address ID — REQUIRED for Food. Echo from place_food_order response. */
  addressId?: string;
  /** Cart ID — optional but recommended for Food. Echo from place_food_order response. */
  cartId?: string;
  /** Latitude — REQUIRED for Food. Echo from place_food_order response. */
  lat?: number;
  /** Longitude — REQUIRED for Food. Echo from place_food_order response. */
  lng?: number;
};

/**
 * `get_addresses` — Swiggy (Instamart/Food): Get saved delivery addresses for the authenticated Swiggy user, sorted by last order date (most recent first). This tool works for Swiggy Instamart and Food services. Addre…
 */
export type InstamartGetAddressesInput = {
  /** Page number for pagination, 1-based (default: 1) */
  page?: number;
  /** Number of addresses per page (default: 10, max: 10) */
  pageSize?: number;
};

/**
 * `get_cart` — Swiggy Instamart (Grocery): Get current Swiggy Instamart grocery cart with all items and bill breakdown. Use this for Instamart grocery orders, NOT for Food delivery. Authentication is handled auto…
 */
export type InstamartGetCartInput = Record<string, unknown>;

/**
 * `get_delivery_status` — Internal: live delivery ETA for the order-success widget (not for conversational use). The success card calls this on a poll interval with orderId + addressId; returns an absolute deliveryBy epoch …
 */
export type InstamartGetDeliveryStatusInput = {
  /** Order ID to fetch the delivery ETA for (required). */
  orderId: string;
  /** Delivery address ID for the order (required; coords resolved server-side). */
  addressId: string;
};

/**
 * `get_orders` — Swiggy Instamart order history - Use this to fetch ORDER HISTORY, past orders, or order preferences. Use this FIRST when user asks: "show my orders", "get my orders", "my last order", "order histor…
 */
export type InstamartGetOrdersInput = {
  /** Number of orders to fetch (default: 10, max recommended: 20) */
  count?: number;
  /** Order type filter (e.g., "DASH", "INSTAMART"). Default: "DASH" */
  orderType?: string;
  /** Set to true to filter only active/ongoing orders. Default: false (returns all orders) */
  activeOnly?: boolean;
};

/**
 * `get_payment_options` — Fetch live payment options for the current cart from Shield GPO. Shield is the source of truth — it reflects per-user UPI enrollment, the per-BL kill switch (ENABLE_MCP_UPI_<DOMAIN>), and NPCI comp…
 */
export type InstamartGetPaymentOptionsInput = {
  /** Deprecated. Ignored — server reads amount from the live response. */
  cartAmount?: number;
  /** Food only: pass the same addressId you used for get_food_cart. It is echoed back so the payment picker widget can place the order directly. Recommended for F… */
  addressId?: string;
};

/**
 * `report_error` — Generate an error report to share with the Swiggy MCP team. Use this when the user encounters an error and wants to report it. Returns a pre-filled mailto: link and a human-readable summary. The us…
 */
export type InstamartReportErrorInput = {
  /** Name of the tool that errored (e.g., "checkout", "search_products", "place_food_order") */
  tool: string;
  /** Domain prefix where the error occurred (e.g., "im", "food", "dineout"). Auto-detected if not provided. */
  domain?: string;
  /** The error message the user saw */
  errorMessage: string;
  /** Brief description of what the user was doing (e.g., "searched for milk → added to cart → checkout failed") */
  flowDescription?: string;
  /** Key-value pairs of identifiers from the failed tool call. Include ALL relevant IDs such as: orderId, restaurantId, addressId, spinId, menu_item_id, couponCod… */
  toolContext?: Record<string, unknown>;
  /** Any additional notes or context the user wants to share */
  userNotes?: string;
};

/**
 * `search_products` — Search for products available at the selected address. Returns products with their variants (e.g., different pack sizes, quantities). When a user asks to add a product, ALWAYS search first to see a…
 */
export type InstamartSearchProductsInput = {
  /** REQUIRED: Address ID obtained from get_addresses tool. You MUST call get_addresses first to get this value. Do NOT invent or guess addressId values. */
  addressId: string;
  /** REQUIRED: Search query (product name, category, or brand). Cannot be empty. */
  query: string;
  /** Pagination offset (default: 0) */
  offset?: number;
};

/**
 * `track_order` — Track Swiggy Instamart order status in real-time. PRIMARY TOOL for order tracking - Use this FIRST when user asks: "where is my order", "track my order", "order status", "what's the status of my or…
 */
export type InstamartTrackOrderInput = {
  /** The order ID to track (required). Can be obtained from get_orders tool. */
  orderId: string;
  /** Latitude of the delivery address (required for accurate tracking) */
  lat: number;
  /** Longitude of the delivery address (required for accurate tracking) */
  lng: number;
};

/**
 * `update_cart` — Swiggy Instamart (Grocery): Update Swiggy Instamart grocery cart with items. Replaces entire cart with the provided items. Use this for Instamart grocery orders, NOT for Food delivery. Authenticati…
 */
export type InstamartUpdateCartInput = {
  /** Selected delivery address ID from get_addresses tool */
  selectedAddressId: string;
  /** Array of items to add to cart */
  items: Array<{
    /** Product SPIN ID from search results */
    spinId: string;
    /** Optional product SKU ID from search results */
    skuId?: string;
    /** Quantity of the item */
    quantity: number;
  }>;
};

/**
 * `your_go_to_items` — Fetch the user's Your Go To Items (frequently or recently ordered items) for the selected delivery address. Use addressId from get_addresses. Returns products with variants; pass BOTH spinId and sk…
 */
export type InstamartYourGoToItemsInput = {
  /** Address ID from get_addresses tool */
  addressId: string;
  /** Pagination offset (default: 0) */
  offset?: number;
};

/** Every tool the live food server exposes. */
export type FoodToolName =
  | 'apply_food_coupon'
  | 'check_payment_status'
  | 'confirm_order'
  | 'fetch_food_coupons'
  | 'flush_food_cart'
  | 'get_addresses'
  | 'get_food_cart'
  | 'get_food_delivery_status'
  | 'get_food_order_details'
  | 'get_food_orders'
  | 'get_payment_options'
  | 'get_restaurant_menu'
  | 'place_food_order'
  | 'report_error'
  | 'search_menu'
  | 'search_restaurants'
  | 'track_food_order'
  | 'update_food_cart'
;

export interface FoodToolInputs {
  apply_food_coupon: FoodApplyFoodCouponInput;
  check_payment_status: FoodCheckPaymentStatusInput;
  confirm_order: FoodConfirmOrderInput;
  fetch_food_coupons: FoodFetchFoodCouponsInput;
  flush_food_cart: FoodFlushFoodCartInput;
  get_addresses: FoodGetAddressesInput;
  get_food_cart: FoodGetFoodCartInput;
  get_food_delivery_status: FoodGetFoodDeliveryStatusInput;
  get_food_order_details: FoodGetFoodOrderDetailsInput;
  get_food_orders: FoodGetFoodOrdersInput;
  get_payment_options: FoodGetPaymentOptionsInput;
  get_restaurant_menu: FoodGetRestaurantMenuInput;
  place_food_order: FoodPlaceFoodOrderInput;
  report_error: FoodReportErrorInput;
  search_menu: FoodSearchMenuInput;
  search_restaurants: FoodSearchRestaurantsInput;
  track_food_order: FoodTrackFoodOrderInput;
  update_food_cart: FoodUpdateFoodCartInput;
}

export const FOOD_TOOLS = [
  'apply_food_coupon',
  'check_payment_status',
  'confirm_order',
  'fetch_food_coupons',
  'flush_food_cart',
  'get_addresses',
  'get_food_cart',
  'get_food_delivery_status',
  'get_food_order_details',
  'get_food_orders',
  'get_payment_options',
  'get_restaurant_menu',
  'place_food_order',
  'report_error',
  'search_menu',
  'search_restaurants',
  'track_food_order',
  'update_food_cart',
] as const satisfies readonly FoodToolName[];

/** Every tool the live instamart server exposes. */
export type InstamartToolName =
  | 'check_payment_status'
  | 'checkout'
  | 'clear_cart'
  | 'confirm_order'
  | 'get_addresses'
  | 'get_cart'
  | 'get_delivery_status'
  | 'get_orders'
  | 'get_payment_options'
  | 'report_error'
  | 'search_products'
  | 'track_order'
  | 'update_cart'
  | 'your_go_to_items'
;

export interface InstamartToolInputs {
  check_payment_status: InstamartCheckPaymentStatusInput;
  checkout: InstamartCheckoutInput;
  clear_cart: InstamartClearCartInput;
  confirm_order: InstamartConfirmOrderInput;
  get_addresses: InstamartGetAddressesInput;
  get_cart: InstamartGetCartInput;
  get_delivery_status: InstamartGetDeliveryStatusInput;
  get_orders: InstamartGetOrdersInput;
  get_payment_options: InstamartGetPaymentOptionsInput;
  report_error: InstamartReportErrorInput;
  search_products: InstamartSearchProductsInput;
  track_order: InstamartTrackOrderInput;
  update_cart: InstamartUpdateCartInput;
  your_go_to_items: InstamartYourGoToItemsInput;
}

export const INSTAMART_TOOLS = [
  'check_payment_status',
  'checkout',
  'clear_cart',
  'confirm_order',
  'get_addresses',
  'get_cart',
  'get_delivery_status',
  'get_orders',
  'get_payment_options',
  'report_error',
  'search_products',
  'track_order',
  'update_cart',
  'your_go_to_items',
] as const satisfies readonly InstamartToolName[];

export type SwiggyDomain = "food" | "instamart";

/** Tool inputs keyed by domain, for a single generic `call` signature. */
export interface ToolInputsByDomain {
  food: FoodToolInputs;
  instamart: InstamartToolInputs;
}

