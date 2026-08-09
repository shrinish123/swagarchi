
Swiggy Instamart: Live delivery ETA poller for the order-success widget. Returns absolute ETA epoch, poll cadence, and terminal state flags. Widget-only — use track_order for conversational use.

Swiggy Instamart: Live delivery ETA poller, designed for the Instamart order-success widget. Called by the widget on a fixed cadence with `orderId` + `addressId`. Returns an absolute ETA epoch (`deliveryBy`), server timestamp (`serverNow`), and terminal state flags (`delivered`, `cancelled`) so the widget knows when to stop polling.

> **Widget-only tool.** This tool is intended for widget/UI polling loops. For conversational delivery tracking, use [`track_order`](/docs/reference/instamart/track_order.md) instead.

> **Eligibility gate:** Gated by the IM_LIVE_ETA feature flag and the MCP UPI whitelist. For ineligible users the tool returns `success: true` with `data.disabled: true` — the widget should stop polling.

## Example

**TypeScript**
```ts
const result = await client.callTool({
  name: "get_delivery_status",
  arguments: {
    orderId: "ord_01HXYZ",
    addressId: "addr_01HXYZ",
  },
});
```

**Python**
```py
result = await session.call_tool(
  "get_delivery_status",
  arguments={
    "orderId": "ord_01HXYZ",
    "addressId": "addr_01HXYZ",
  },
)
```

**curl**
```bash
curl -X POST https://mcp.swiggy.com/im \
  -H "Authorization: Bearer $SWIGGY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "method": "tools/call",
    "params": {
      "name": "get_delivery_status",
      "arguments": {
    "orderId": "ord_01HXYZ",
    "addressId": "addr_01HXYZ"
      }
    },
    "id": 1
  }'
```

## Parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `orderId` | `string` | **yes** | Order ID to track (from `checkout` response). |
| `addressId` | `string` | **yes** | Address ID — used internally to resolve delivery coordinates. |

Session credentials (user identity, access token) are supplied automatically by the authenticated MCP session - you do not pass them in the tool call. See [Authenticate](/docs/start/authenticate.md).

## Response

```json
{
  "success": true,
  "data": {
    "orderId": "string",
    "deliveryBy": 1234567890000,
    "serverNow": 1234567890000,
    "pollIntervalSec": 45,
    "etaText": "35-40 mins",
    "cancelled": false,
    "delivered": false,
    "statusText": "Arrived at location",
    "disabled": true
  }
}
```

- `deliveryBy` — absolute epoch ms of the max ETA. `null` if not parseable from the tracking API.
- `serverNow` — server timestamp at call time. Widget uses this to compute a live countdown.
- `pollIntervalSec` — cadence (seconds) to use for the next poll call.
- `etaText` — raw ETA string from the tracking API (e.g. `"35-40 mins"`).
- `cancelled` / `delivered` — terminal state flags. Widget must stop polling when either is `true`.
- `statusText` — human-readable tracking title (e.g. `"On the way"`, `"Almost there…"`). Present only during active delivery when no numeric ETA is available.
- `disabled: true` — user not eligible (flag off or not whitelisted). Widget should stop polling immediately.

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
| **Name** | `get_delivery_status` |
| **MCP Server** | [Instamart](/docs/reference/instamart.md) |
| **Endpoint** | `POST mcp.swiggy.com/im` |
| **Stage** | Track |
| **Behaviour** | read-only |

---

### get_order_details

