
Clear (remove all items from) the Instamart cart. Authentication is handled automatically.

Clear (remove all items from) the Instamart cart. Authentication is handled automatically.

## Example

**TypeScript**
```ts
const result = await client.callTool({
  name: "clear_cart",
  arguments: {},
});
```

**Python**
```py
result = await session.call_tool(
  "clear_cart",
  arguments={},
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
      "name": "clear_cart",
      "arguments": {}
    },
    "id": 1
  }'
```

## Parameters

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |

Session credentials (user identity, access token) are supplied automatically by the authenticated MCP session - you do not pass them in the tool call. See [Authenticate](/docs/start/authenticate.md).

## Response

Success — no payload, confirmation via `success: true` and `message`:

```json
{
  "success": true,
  "message": "Cart cleared successfully. All items have been removed from the cart."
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
| **Name** | `clear_cart` |
| **MCP Server** | [Instamart](/docs/reference/instamart.md) |
| **Endpoint** | `POST mcp.swiggy.com/im` |
| **Stage** | Cart |
| **Behaviour** | mutating |

## Next in this journey →

Continue with [`update_cart`](/docs/reference/instamart/update_cart.md).

---

### confirm_order

