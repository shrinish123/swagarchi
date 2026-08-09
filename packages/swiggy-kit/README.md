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

Swiggy documents a uniform `{success, data, message}` envelope. Over MCP, that
envelope reaches a client for **three tools out of thirty-two**. Measured on
2026-08-09:

| Mode | `content[0].text` | `structuredContent` | Used by |
| --- | --- | --- | --- |
| structured | prose written for the LLM | the payload, **unwrapped** | most reads |
| envelope | `{success,data,message}` JSON | **absent** | 3 Instamart tools |
| failure | prose + `Report ID: ERR-…` | **`{}` — present but empty** | every failure |

Both success modes appear **within the Instamart server**, so you cannot pick
one strategy per server. And because failures ship an empty-but-present
`structuredContent`, "structuredContent exists ⇒ success" is wrong.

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

## Status

| Component | State |
| --- | --- |
| `normalize` / `SwiggyResult` | ✅ verified against 16 recorded production responses |
| `classify` / error codes | ✅ 2 rules measured, the rest documented-but-unverified |
| Typed tool wrappers | ⏳ next — generated from the live `inputSchema` |
| `SessionManager` | ⏳ one session/user, sequential init, backoff, rate-limit headers |
| `IdempotentOrderPlacer` | ⏳ check-then-retry for the three non-idempotent tools |
| `PaymentFlow` | ⏳ headless UPI, capped poll, per-server confirm contracts |

The read path is verified. The write path — cart mutation, order placement,
payments — is still docs-derived, because verifying it against production would
mean spending real money. That closes with staging access.

## Licence

MIT
