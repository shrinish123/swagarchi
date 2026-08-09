
Every Swiggy MCP tool, grouped by server and journey stage.

Every tool, every parameter, every error - for all three Swiggy MCP servers.

44 tools across 3 servers. Pick a server or browse by journey stage in the sidebar.

| Server | Endpoint | Tools |
| --- | --- | --- |
| [Food](/docs/reference/food.md) | `POST mcp.swiggy.com/food` | 17 |
| [Instamart](/docs/reference/instamart.md) | `POST mcp.swiggy.com/im` | 16 |
| [Dineout](/docs/reference/dineout.md) | `POST mcp.swiggy.com/dineout` | 11 |

Every server now exposes a shared **Payment** stage — `get_payment_options`, `check_payment_status`, and `confirm_order` — for in-chat UPI. Jump to each server's payment tools: [Food](/docs/reference/food/get_payment_options.md), [Instamart](/docs/reference/instamart/get_payment_options.md), [Dineout](/docs/reference/dineout/get_payment_options.md).

## Error codes

All tools share a common error envelope and error-code catalogue. See [Error codes](/docs/reference/errors.md).

---

### apply_coupon

