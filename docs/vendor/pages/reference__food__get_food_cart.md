
Get current food delivery cart with all items. PRIMARY FOOD DELIVERY SERVICE - Use this to view cart contents when ordering food for delivery. Swiggy Food delivery. Response includes valid_addons fie...

Get current food delivery cart with all items. PRIMARY FOOD DELIVERY SERVICE - Use this to view cart contents when ordering food for delivery. Swiggy Food delivery. Response includes valid_addons field for each item which shows which addons are valid based on the selected variants. Use this to determine which addons can be added. NOT for groceries or restaurant reservations.

## Example

**TypeScript**
```ts
const result = await client.callTool({
  name: "get_food_cart",
  arguments: {
    addressId: "addr_01HXYZ",
  },
});
```

**Python**
```py
result = await session.call_tool(
  "get_food_cart",
  arguments={
    "addressId": "addr_01HXYZ",
  },
)
```

**curl**
```bash
curl -X POST https://mcp.swiggy.com/food \
  -H "Authorization: Bearer $SWIGGY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "get_food_cart",
      "arguments": {
    "addressId": "addr_01HXYZ"
      }
    },
    "id": 1
  }'
```

## Parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `addressId` | `string` | **yes** | Address ID to get accurate delivery charges based on location. |
| `restaurantName` | `string` | no | Restaurant name from search_restaurants or search_menu results. Pass this so the cart widget can display the restaurant name (the cart API does not always return it). |

Session credentials (user identity, access token) are supplied automatically by the authenticated MCP session - you do not pass them in the tool call. See [Authenticate](/docs/start/authenticate.md).

## Response

All Swiggy MCP tools return:

```json
{
  "success": true,
  "data": { /* tool-specific payload */ },
  "message": "optional human-readable message"
}
```

On failure:

```json
{
  "success": false,
  "error": { "message": "description of what went wrong" }
}
```

See [Error codes](/docs/reference/errors.md) for the full catalogue.

## Details

| Field | Value |
| --- | --- |
| **Name** | `get_food_cart` |
| **MCP Server** | [Food](/docs/reference/food.md) |
| **Endpoint** | `POST mcp.swiggy.com/food` |
| **Stage** | Cart |
| **Behaviour** | read-only |

## Response fields

The `data` object always includes `addressId`. The remaining payment fields depend on whether the user is UPI-whitelisted:

**Non-whitelisted users** — payment options returned inline:

```json
{
  "data": {
    "addressId": "string",
    "availablePaymentMethods": ["string"],
    "paymentOptions": {
      "allMethods": [],
      "upiMethods": [],
      "allGroups": [],
      "paymentAmount": 0,
      "markdown": "string"
    },
    "gpoError": "string"
  }
}
```

**Whitelisted users (UPI-enabled)** — `availablePaymentMethods` is **absent**. The tool's message will instruct you to call `get_payment_options` instead.

```json
{
  "data": {
    "addressId": "string"
  }
}
```

- `data.gpoError` — present only when the GPO fetch fails during cart load.

## Agent guidance

How Swiggy agents and orchestration logic use this tool. Surface these expectations in your prompts or tool-selection policies.

PAYMENT METHODS: `availablePaymentMethods` is present in `data` **only for non-whitelisted users**. For UPI-whitelisted users it is absent — call `get_payment_options` instead. Never assume `availablePaymentMethods` is always present.

COUPON NOTE: The response may include offers.coupon_applied with coupon_discount=0 - this means the coupon is auto-suggested (best available) but NOT actually applied. Do NOT tell the user a coupon is "applied" or show savings unless coupon_discount > 0.

## Next in this journey →

Continue with [`apply_food_coupon`](/docs/reference/food/apply_food_coupon.md).

---

### get_food_delivery_status

