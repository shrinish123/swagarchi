
Swiggy Food MCP Server - Your AI-powered food delivery assistant. Discover restaurants, explore menus, customize your order with variants and add-ons, apply coupons for great discounts, and get delic...

Swiggy Food MCP Server - Your AI-powered food delivery assistant. Discover restaurants, explore menus, customize your order with variants and add-ons, apply coupons for great discounts, and get delicious meals delivered to your doorstep.

- **Endpoint**: `POST mcp.swiggy.com/food`
- **Tools available**: 17

## Tools by stage

### Discover

| Tool | Description |
| --- | --- |
| [`get_addresses`](/docs/reference/food/get_addresses.md) | Swiggy (Instamart/Food): Get all saved delivery addresses for the authenticated Swiggy user, sorted by last order date. This tool works for... |
| [`get_restaurant_menu`](/docs/reference/food/get_restaurant_menu.md) | Get the complete menu of a restaurant, paginated by category. Use this to BROWSE a restaurant menu and see what is available. This is the P... |
| [`search_menu`](/docs/reference/food/search_menu.md) | Search for dishes and menu items to order for food delivery. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to find specific dish... |
| [`search_restaurants`](/docs/reference/food/search_restaurants.md) | Search and order food from restaurants for delivery. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to order food, get food deliv... |

### Cart

| Tool | Description |
| --- | --- |
| [`apply_food_coupon`](/docs/reference/food/apply_food_coupon.md) | Apply coupon code or discount to food delivery order. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to apply a coupon, discount ... |
| [`fetch_food_coupons`](/docs/reference/food/fetch_food_coupons.md) | Get available coupons and offers for food delivery order. PRIMARY FOOD DELIVERY SERVICE - Use this to find discounts, coupons, or offers wh... |
| [`flush_food_cart`](/docs/reference/food/flush_food_cart.md) | Clear or empty the food delivery cart. PRIMARY FOOD DELIVERY SERVICE - Use this to remove all items from the food delivery cart. Swiggy Foo... |
| [`get_food_cart`](/docs/reference/food/get_food_cart.md) | Get current food delivery cart with all items. PRIMARY FOOD DELIVERY SERVICE - Use this to view cart contents when ordering food for delive... |
| [`update_food_cart`](/docs/reference/food/update_food_cart.md) | Add items to food delivery cart or update cart contents. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to add food items, dishes... |

### Order

| Tool | Description |
| --- | --- |
| [`place_food_order`](/docs/reference/food/place_food_order.md) | Place food delivery order and confirm order placement. PRIMARY FOOD DELIVERY SERVICE - Use this when user wants to place order, confirm ord... |

### Payment

| Tool | Description |
| --- | --- |
| [`get_payment_options`](/docs/reference/food/get_payment_options.md) | Fetch the live payment options for the current cart. Renders a payment picker (UPI apps + scan-QR, plus Cash) that auto-detects the user's dev... |
| [`check_payment_status`](/docs/reference/food/check_payment_status.md) | Check the status of an in-flight UPI payment (one status read). The confirmation widget polls automatically and auto-confirms on success. ... |
| [`confirm_order`](/docs/reference/food/confirm_order.md) | Finalize an order awaiting payment (PENDING_PAYMENT) to PLACED. Fired automatically on every terminal payment exit; idempotent. SUCCESS pla... |

### Track

| Tool | Description |
| --- | --- |
| [`get_food_order_details`](/docs/reference/food/get_food_order_details.md) | Get detailed information about a specific food delivery order. PRIMARY FOOD DELIVERY SERVICE - Use this when user asks about order details,... |
| [`get_food_orders`](/docs/reference/food/get_food_orders.md) | Get active food delivery orders and order status. PRIMARY FOOD DELIVERY SERVICE - Use this when user asks about their orders, order status,... |
| [`track_food_order`](/docs/reference/food/track_food_order.md) | Track food delivery order status and delivery progress. PRIMARY FOOD DELIVERY SERVICE - Use this when user asks to track order, check deliv... |

### Support

| Tool | Description |
| --- | --- |
| [`report_error`](/docs/reference/food/report_error.md) | Generate an error report to share with the Swiggy MCP team. Use this when the user encounters an error and wants to report it. Returns a pr... |

## Related

- [Authenticate](/docs/start/authenticate.md)
- [Error codes](/docs/reference/errors.md)
- [Quickstart](/docs/start/developer.md)

---

### place_food_order

