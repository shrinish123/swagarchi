# @bawarchi/swiggy-mcp-mock

A localhost mock of Swiggy's **Food** and **Instamart** MCP servers — with the
envelope quirks left in on purpose, and fault injection for the failures that
actually bite in production.

You cannot get Swiggy MCP credentials without shipping something first, and once
you have them you still cannot ask the live server to return a 503 *after* it
committed your order. This package gives you both.

```bash
pnpm add -D @bawarchi/swiggy-mcp-mock
```

```ts
import { createMock, startMockServer } from '@bawarchi/swiggy-mcp-mock';

const mock = createMock({ seed: 'ci' });
const handle = await startMockServer({ mock });

// Point your client at handle.endpoint('food') / handle.endpoint('instamart')
// and change nothing else.
```

## Why a mock and not fixtures

Recorded HTTP fixtures capture shapes. They cannot capture *state machines*, and
almost every interesting Swiggy failure is stateful:

- an item that is in stock during `search_products` and gone by `update_cart`
- a cart that expires between two turns of a conversation
- a payment that reads `pending` for 30 seconds and then settles
- an order placement that **succeeds server-side and then returns 503**

That last one is the reason this package exists. `place_food_order`, `checkout`
and `book_table` are not idempotent. A client that blind-retries on 5xx will
double-order a real person's dinner. You cannot test that against a fixture, and
you should not discover it in production.

```ts
mock.scenario('place-order-5xx-but-placed');

await client.callTool({ name: 'place_food_order', arguments: { addressId } });
// ↑ throws 503

// ...but the order is real. Check before you retry.
const orders = await client.callTool({
  name: 'get_food_orders',
  arguments: { addressId },   // required live, though the docs list no params
});
// → one CONFIRMED order
```

## The response-shape table

Swiggy documents a uniform `{success, data, message}` envelope. **Over MCP, that
envelope mostly does not exist.** Everything below was measured against live
`mcp.swiggy.com` on 2026-08-09 and is verified continuously by
[`@bawarchi/swiggy-conformance`](../swiggy-conformance) — currently **0
high-severity divergences** across 11 comparable read tools.

### Delivery mode varies per tool

| Mode | `content[0].text` | `structuredContent` | Which tools |
| --- | --- | --- | --- |
| **structured** | prose written for the LLM | the payload, **unwrapped** | most Food + Instamart reads |
| **envelope** | `{success,data,message}` JSON | **absent** | Instamart `search_products`, `your_go_to_items`, `get_cart` |

Both modes appear **within the Instamart server**, so you cannot pick one
strategy per server. A client needs all three steps:

```ts
if (result.structuredContent) return result.structuredContent;   // 1
try { return JSON.parse(text).data } catch {}                    // 2
return { message: text };                                        // 3 — prose
```

Skipping step 1 is what broke our first live run: `JSON.parse` on
`"Found 2 saved addresses…"`.

### Shapes and types that surprise

| # | Reality | Where |
| --- | --- | --- |
| 1 | Lists are **keyed objects**, never bare arrays (`{addresses, total, pagination}`) | every list tool |
| 2 | `totalRatings` and `costForTwo` are **strings**; `avgRating` is a number | `search_restaurants` |
| 3 | `inStock` is a **number**, not a boolean | menu items |
| 4 | **snake_case beside camelCase**: `menu_item_id`, `restaurant_id`, `valid_addons` | `search_menu`, cart |
| 5 | The response shape **changes with the arguments** — scoped `search_menu` drops `restaurant_id` and adds `addons` / `variantsV2` | `search_menu` |
| 6 | An empty cart leaks the **raw upstream response** — `statusCode`, `tid`, `sid`, `deviceId` | `get_food_cart` |
| 7 | Zero coupons returns a bare **`{}`**, not `{coupons: []}` | `fetch_food_coupons` |
| 8 | Prices are **nested** `{mrp, offerPrice, unitLevelPrice}`; stock is `isInStockAndAvailable` | Instamart variations |
| 9 | `cartTotalAmount` is a **string** | Instamart `get_cart` |
| 10 | Fields are **omitted, not nulled** — `rating`, `sla`, `badges`, `maxQuantity` come and go per item | catalogues |
| 11 | Some menu categories carry `subcategories` **instead of** `items` | `get_restaurant_menu` |
| 12 | `success: true` on a **failed payment** — outcome is on `data.status` | `check_payment_status` |

### Where the docs are wrong

Measured contradictions of the reference pages, all reproduced here:

| Topic | Docs say | Production does |
| --- | --- | --- |
| `get_payment_options`, no methods | returns `success: false` | returns **success** with `allMethods: []`, `paymentAmount: null` |
| `fetch_food_coupons` | no parameters | requires **`restaurantId` + `addressId`** |
| `get_food_orders` | no parameters | requires **`addressId`** |
| `apply_food_coupon` | `code` | **`couponCode`** + `addressId` |
| `confirm_order` | Food needs `addressId`+`lat`+`lng` | only **`orderId`** required, on both servers |
| `track_order` (IM) | `orderId` | **`orderId` + `lat` + `lng`** |
| Instamart tool count | 19 documented | **14 exposed**; `apply_coupon`, `list_coupons`, `create_address`, `delete_address`, `get_order_details` do not exist |

Food matches exactly at 18 tools.

## Fault injection

Faults are armed as **named scenarios**, so a test reads as the failure it is
asserting rather than as a pile of configuration.

```ts
mock.scenario('cart-expired');
mock.scenario('stock-out-after-search');
mock.scenario('rate-limited');
```

`swiggy-mcp-mock --list-scenarios` prints them all. Current set:

| Scenario | What it reproduces |
| --- | --- |
| `happy-path` | No faults — the baseline |
| `place-order-5xx-but-placed` | 503 **after** the order landed. Blind retry double-orders. |
| `checkout-5xx-but-placed` | The same trap on Instamart |
| `place-order-5xx-not-placed` | 503 with nothing committed — retry is genuinely safe |
| `cart-expired` | `CART_EXPIRED` mid-conversation |
| `stock-out-after-search` | In stock at search, gone at cart — the read-then-write race |
| `restaurant-closes-after-search` | OPEN at discovery, CLOSED at order |
| `rate-limited` | 429 + `Retry-After` |
| `transient-5xx-then-recovery` | Two failures then success — what backoff is *for* |
| `upstream-timeout` | 504 on discovery |
| `slow-responses` | 2s latency on everything |
| `token-expired` | 401 / JSON-RPC `-32001` |
| `address-not-serviceable` | Instamart outside its polygon |
| `min-order-not-met` | Under the ₹99 floor |
| `no-payment-methods` | `get_payment_options` finds nothing payable |
| `coupon-requires-online-payment` | Valid coupon, unusable on the Cash path |

Ad-hoc rules when a scenario is too coarse:

```ts
mock.arm({ kind: 'UPSTREAM_ERROR', tools: ['search_restaurants'], times: 2 });
mock.arm({ kind: 'SLOW_RESPONSE', delayMs: 5000, times: Infinity });
```

Over HTTP, without an in-process handle:

```bash
curl -X POST localhost:5100/_mock/scenario -d '{"scenario":"rate-limited"}'
curl -X POST localhost:5100/_mock/scenario -d '{"clear":true}'
curl localhost:5100/_mock/state
```

## Payments

UPI is the one flow you cannot drive from outside — there is no real app to tap
— so the outcome is scripted rather than injected:

```ts
const mock = createMock({
  paymentOutcome: 'refund-initiated',  // success | paid | failed | cancelled
                                       // | cart_changed | refund-initiated
  paymentResolveAfterMs: 30_000,       // reads `pending` until then
});
```

With `paymentResolveAfterMs > 0` the first `check_payment_status` returns
`pending`, which is what forces your client to actually implement the capped
poll instead of assuming one read is enough. Advance the clock rather than
sleeping:

```ts
import { manualClock } from '@bawarchi/swiggy-mcp-mock';
const clock = manualClock();
const mock = createMock({ clock, paymentResolveAfterMs: 30_000 });
// ...place order, poll → pending
clock.advance(31_000);
// ...poll → success, order CONFIRMED
```

The per-server `confirm_order` contracts are enforced, including the trap where
Food's `check_payment_status` silently leaves the order pending if you don't echo
`orderId` + `addressId` + `lat` + `lng`.

## Determinism

Fixed seed, fixed clock epoch, deep-cloned seed data per instance. The same seed
produces byte-identical responses on every machine, and one test's stock
depletion never leaks into the next. `Math.random()` and `Date.now()` are not
used in the domain layer.

```ts
createMock({ seed: 'ci' });                    // reproducible
createMock({ seed: 'ci', clock: systemClock() }); // wall-clock, for a long-running server
```

## Rate limiting

The HTTP host enforces Swiggy's documented quotas — 70 req/min/user/server,
30/min for writes, 2× burst over 10s — sets `X-RateLimit-*` on every response,
and returns `429` + `Retry-After` when you cross the line. Disable it for tests
that aren't about throttling:

```ts
await startMockServer({ mock, rateLimits: false });
```

## Seeded catalogue

Bengaluru, deliberately mixed so the awkward branches are reachable without
faults: 7 restaurants (one `CLOSED`, one `UNAVAILABLE`), menus that use **both**
the legacy `variations` and the newer `variantsV2` formats, an addon group gated
on variant selection (so `valid_addons` means something), an out-of-stock dish,
20 Instamart products with SKU-level `spinId`s and one zero-stock variation, a
"Your Go To Items" list, and 4 addresses of which one is outside Instamart's
serviceable area.

## CLI

```bash
npx swiggy-mcp-mock --port 5100 --seed ci --scenario cart-expired
```

```
  -p, --port <n>        Port (default 5100)
      --seed <s>        Deterministic seed
      --scenario <n>    Arm a scenario at startup
      --real-clock      Wall-clock instead of the fixed test epoch
      --list-scenarios  Print available scenarios
```

Endpoints match Swiggy's real paths — `POST /food`, `POST /im` — so switching
between the mock and production is a base-URL change.

The CLI logs each call in the shape Swiggy's observability guidance asks for
(`event: "mcp_tool_call"` with tool, session id, duration and status), which is
also a handy way to watch what your agent is really doing.

## Coverage

| Server | Status |
| --- | --- |
| Food | ✅ 18 tools — **exact match** with production |
| Instamart | ✅ 14 tools — **exact match** with production |
| Dineout | ⏳ Envelope quirks modelled; tools not yet implemented |

Verified by running [`@bawarchi/swiggy-conformance`](../swiggy-conformance)
against live `mcp.swiggy.com` on 2026-08-09: **0 high-severity divergences**
across 11 comparable read tools.

## Caveats

**The read path is verified; the write path is not.** Conformance runs read-only
against production, because a mutating call there spends real money and delivers
real food. So cart mutation, order placement and the payment state machine are
still docs-derived, and marked unverified in `delivery.ts`. That gap closes with
staging access, where writes are safe.

Where the docs describe behaviour only in prose — coupon stacking, exact
`similarProducts` grouping, real ETA modelling — the mock approximates and says
so at the point of implementation.

## Licence

MIT
