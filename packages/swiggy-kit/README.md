# @bawarchi/swiggy-kit

A typed client for Swiggy's MCP servers.

The hard part of this platform isn't calling tools — it's that the same protocol
carries payloads three different ways, there are no error codes, and the
order-placement tools aren't safe to retry. This package is those problems,
solved once.

Everything here is **verified against live production**, not derived from the
docs — which contradict production in a dozen measured places.

```bash
pnpm add @bawarchi/swiggy-kit
```

## The problem it solves

Swiggy documents a uniform `{success, data, message}` envelope. What arrives
over MCP is four different shapes, split by **server** and by **outcome**.
Measured 2026-08-16:

| | `content[0].text` | `structuredContent` |
| --- | --- | --- |
| **Food** success | prose written for the LLM | the payload, **unwrapped** |
| **Food** failure | prose + `Report ID: ERR-…` | **`{}` — present but empty** |
| **Instamart** success | `{success,data,message}` JSON | the payload, **unwrapped** |
| **Instamart** failure | `{success,error,reportId}` JSON | **the whole envelope** |

Read the bottom-right cell again. On an Instamart failure `structuredContent`
is present, non-empty, and contains `success: false` — so
"structuredContent exists ⇒ success" is not merely wrong, it is confidently
wrong in the direction that costs you. On Instamart the text block and
`structuredContent` also carry *different shapes* for the same response: one
wrapped, one not.

> **This table moved once already.** On 2026-08-09 those Instamart tools sent
> the envelope with **no** `structuredContent` at all, and only three of them
> did it. A week later every Instamart tool sends both. Nothing announced the
> change; a conformance run caught it. Whatever you build, do not hard-code a
> per-tool mode — which is exactly the mistake this table would have led you
> into if you had read the previous version of it.

```ts
import { normalize } from '@bawarchi/swiggy-kit';

const result = normalize<{ addresses: Address[] }>(
  await client.callTool({ name: 'get_addresses', arguments: {} }),
);

if (result.ok) {
  result.data.addresses;   // the payload, unwrapped, whichever mode was used
  result.message;          // the human-readable text, always populated
  result.source;           // 'structuredContent' | 'jsonEnvelope' — for debugging
} else {
  result.error.code;       // 'ADDRESS_NOT_FOUND' | 'CART_EXPIRED' | …
  result.error.message;    // just the useful line, boilerplate stripped
  result.error.reportId;   // 'ERR-MSM1KS55-B74P' — quote this to Swiggy support
  result.error.retriable;  // false — and it defaults to false when unsure
}
```

Naively calling `JSON.parse` on the text block throws
`Unexpected token 'F', "Found 2 sa"…`. That is a real error from a real run, and
it is why this package exists.

## Error classification

Swiggy ships no `error.code`. Their docs say a symbolic registry is planned and
instruct clients to classify by message text in the meantime. `classify()` is
that, with the code names Swiggy has already published — so when the registry
ships this module becomes a pass-through, not a rewrite.

Production also appends two boilerplate lines to every failure:

```
Address with ID xyz not found                    ← the only useful line
Report ID: ERR-MSM1KS55-B74P
Something went wrong. If this persists, quote report ID: … mcp-support@swiggy.in.
```

Classifying on the concatenation would match "something went wrong" on
*everything*. `parseErrorText()` splits them; the report id is preserved
separately for support tickets.

**Unknown failures default to `retriable: false`.** Retrying something you don't
understand is how a client double-orders someone's dinner.

`classifierCoverage()` reports which rules are backed by observation versus
which still come from the docs, so the gap stays visible instead of implied.

## How it's tested

Two suites, deliberately:

- **Against recorded production responses** — 16 real responses, sanitized, from
  `@bawarchi/swiggy-conformance`. This is what stops the kit's correctness from
  inheriting any guess our mock makes.
- **Against `@bawarchi/swiggy-mcp-mock`** — for the failure modes production
  will never produce on demand: injected 5xx, cart expiry, rate limiting.

Both matter. A normalizer that only worked against one of them would make
everything downstream untrustworthy.

## Placing an order without double-charging anyone

`place_food_order`, `checkout` and `book_table` are **not idempotent**. The
failure isn't a bare retry loop — placement clears the cart, so a second
identical call usually just fails. It's an **agent re-running its plan**:
rebuild the cart, place again. That's what an LLM does with an error it doesn't
understand, and it charges a real person twice.

```ts
const outcome = await placeOrderSafely({
  place: () => session.call('food', 'place_food_order', { addressId, paymentMethod: 'Cash' }),
  checkPlaced: async () => extractOrderRefs((await session.call('food','get_food_orders',{addressId})).data),
  knownOrderIds: before.map((o) => o.orderId),   // else an older order reads as ours
});

outcome.status;
// 'placed'                — normal success
// 'placed-despite-error'  — the 503 lied; the order exists. Do NOT retry.
// 'not-placed'            — terminal failure, nothing landed
// 'indeterminate'         — we could not verify. Ask the user; never retry.
```

That last state is the one most implementations skip. If the *verification*
call fails you don't know whether an order exists, and retrying then is exactly
the duplicate this module exists to prevent.

## Headless UPI

```ts
const order = toPlacedUpiOrder(placed.data);       // undefined for Cash — no payment leg
const outcome = await runPaymentFlow({ order, domain: 'food', checkStatus, confirmOrder });
```

Polls within the window the server gave you, at the interval it asked for —
`check_payment_status` is a ~19s long poll, so hammering it stresses their
payment cache. On Food it echoes `orderId` + `addressId` + `lat` + `lng` on
every poll, without which a **paid** order stays `pending` forever. Confirms
exactly once, and never on `refund-initiated`.

## Session, retry, quota

`SwiggySession` holds one persistent session per user and initialises domains
**sequentially** — connecting to `/food` and `/im` at once multiplies auth
events and is, per Swiggy's docs, the top cause of blocks. Once blocked it
refuses to open new connections until you reset, because continued attempts
extend the incident.

The client-side quota (70/min, 30/min writes, 2× burst over 10s) *delays* a call
that would be throttled rather than waiting to be rejected. `Retry-After` is
honoured as given, never stacked on exponential backoff. Rate-limit headers are
captured by wrapping `fetch`, since the MCP SDK does not expose them.

## Status

| Component | State |
| --- | --- |
| `normalize` / `SwiggyResult` | ✅ verified against 17 recorded production responses |
| `classify` / error codes | ✅ measured on real error text; `classifierCoverage()` shows the gaps |
| Typed tool inputs | ✅ **generated** from the live `inputSchema` for all 32 tools |
| `SwiggySession` | ✅ sequential init, quota, backoff, header capture |
| `placeOrderSafely` | ✅ check-then-retry, tested against the mock's 5xx-but-placed fault |
| `runPaymentFlow` | ✅ capped poll, per-server confirm contracts |

**Tool inputs are verified**; `tools/list` needs no arguments, so the input side
of write tools is checkable read-only. That caught the mock inventing
`cartItems[].itemId` where live wants `menu_item_id`.

**Write-tool responses are not verified** — checking those against production
would mean spending real money. They stay docs-derived until staging access.

Regenerate the types after Swiggy changes anything:

```bash
pnpm conformance:schemas                        # re-capture + diff
pnpm --filter @bawarchi/swiggy-kit codegen      # regenerate types
```

## Licence

MIT
