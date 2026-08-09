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
const orders = await client.callTool({ name: 'get_food_orders', arguments: {} });
// → one CONFIRMED order
```

## The envelope-inconsistency table

Swiggy documents a uniform envelope. Several tools deviate from it, and a client
that assumes the uniform contract breaks on every row below. **This mock
reproduces all of them**, and each has a pinned test — if the mock ever gets
"tidier", the suite fails.

| # | Deviation | Where | What breaks if you assume otherwise |
| --- | --- | --- | --- |
| 1 | `data` is a bare **array** | `get_addresses`, `fetch_food_coupons` | A normalizer typed `data: Record<string, unknown>` |
| 2 | `data` is an **object** on the same server | `search_restaurants` → `{restaurants:[…]}` | Code that learned rule 1 and generalised |
| 3 | `success: true` on a **failed payment** | `check_payment_status` | Branching on `success` reports a failed payment as paid |
| 4 | `success: false` for a **valid business state** | `get_payment_options` → "no methods available" | Treating it as a tool error instead of "offer Cash" |
| 5 | Response shape varies by **account whitelist** | `get_food_cart`: `availablePaymentMethods` present iff *not* UPI-whitelisted | Reading payment methods off the cart for a whitelisted user |
| 6 | Failure envelope carries **`data`** | `place_food_order` Cash-failure → `data.recentOrders` | Missing the duplicate-detection hint Swiggy hands you |
| 7 | Failure envelope carries **`hint`** | UPI failures on `place_food_order` / `checkout` | Losing the message meant for the user |
| 8 | `snake_case` inside a camelCase payload | `valid_addons` on cart lines | Silent `undefined` on the addon-validity check |
| 9 | Field **absent** vs empty array | `similarProducts` omitted entirely when none exist | `.length` on undefined |
| 10 | Payload at the envelope **root** | Dineout `get_available_slots` (no `data`) | Unwrapping `data` unconditionally |
| 11 | Payload keyed **`order`** | Dineout `get_booking_status` | Same |

Rows 10–11 are modelled in the envelope layer; the Dineout tools that emit them
land with that server (see [Coverage](#coverage)).

There is also a set of **doc-internal contradictions** — the tool reference and
the recipe pages disagree. The mock accepts both spellings so you are not
punished for reading either page:

| Input | Reference says | Recipe says |
| --- | --- | --- |
| Food payment method | `"Cash"` | `"COD"` |
| Food cart items key | `cartItems` | `items` |
| Instamart cart address | `selectedAddressId` required | omitted |
| Instamart variants key | `variations` | `.variants[…]` |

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
| `no-payment-methods` | `get_payment_options` → `success:false` |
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
| Food | ✅ 18 tools (17 advertised + widget-only `get_food_delivery_status`) |
| Instamart | ✅ 19 tools (16 advertised + widget-only and gated coupon tools) |
| Dineout | ⏳ Envelope quirks modelled; tools not yet implemented |

Verified against the live reference at
`https://mcp.swiggy.com/builders/llms-full.txt` on 2026-08-09.

## Caveats

Fidelity is bounded by the docs. Where they describe behaviour only in prose —
exact `similarProducts` grouping, coupon stacking rules, real ETA modelling — the
mock approximates and says so at the point of implementation. Treat a green suite
here as "your client handles every failure mode Swiggy documents", not as "your
client works against production". First contact with real credentials will
surface gaps; fold them back in.

## Licence

MIT
