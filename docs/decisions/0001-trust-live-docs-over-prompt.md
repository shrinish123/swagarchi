# ADR 0001 — Reconcile the project brief against the live Swiggy docs

**Status**: Accepted · **Date**: 2026-08-09

## Context

The project brief (CLAUDE.md) carries a snapshot of the Swiggy MCP contract. The
brief itself says: when the docs and the prompt conflict, fetch and trust the
live docs, then update CLAUDE.md.

The live reference is at `https://mcp.swiggy.com/builders/llms-full.txt` (**not**
under `/docs/`, where the brief pointed — that path 404s). It is ~351 KB / 9,243
lines covering 82 pages. A verbatim copy is vendored at
`docs/vendor/swiggy-llms-full.txt`, split per-page into `docs/vendor/pages/`, so
future sessions can diff against a known baseline instead of re-fetching blind.

## Decision

Trust the live docs. Where the docs contradict *themselves* — which happens in
several places — trust the **tool reference page** over the recipe page, because
the reference is generated from the tool definitions while recipes are
hand-written prose. Where both readings are plausible for an *input*, accept
both rather than making callers guess.

## Divergences found

| Topic | Brief said | Live docs say |
| --- | --- | --- |
| Tool count | 35 total (Food 14, IM 13, Dineout 8) | 47 documented. Food 18 pages / 17 advertised, Instamart 19 / 16, Dineout 11 / 10. The gaps are widget-only and gated tools omitted from the index pages. |
| Docs root | `/builders/docs/llms-full.txt` | `/builders/llms-full.txt` |
| Instamart endpoint | not stated | `POST mcp.swiggy.com/im` |
| Error envelope | "sometimes a plain string, sometimes `{message}`" | Uniform: `{success:false, error:{message, reportLink?, reportHint?}}`. `message` always present; the other two optional. |
| Retry cap | 4 attempts | Reference says max 5 retries, backoff to 8s; ship-to-production shows `maxAttempts=4` (500/1000/2000/4000) and a 30s wall-clock budget. **Doc-internal conflict.** |
| Rate limiting | enforced | **Doc-internal conflict**: `operate/rate-limits.md` says enforced today with real 429s; `build/ship-to-production.md` says not enforced in v1.0. |
| Token refresh | "401 → re-run OAuth once" | Correct, and stronger: refresh tokens are **not wired in v1.0**. `/auth/token` only handles `authorization_code`. The 5-day access token *is* the session. |
| `place_food_order` payment | `paymentMethod:"COD"` | Reference documents `"UPI"` or `"Cash"`. The recipe page still passes `"COD"`. **Doc-internal conflict.** |
| `update_food_cart` items | `items` | Reference documents `cartItems` (+ required `addressId`). The recipe passes `items`. **Doc-internal conflict.** |
| `update_cart` (IM) address | not mentioned | Reference documents required `selectedAddressId`. The recipe omits it entirely. **Doc-internal conflict.** |
| `get_food_cart` | one shape | Shape **varies by UPI whitelist**: `availablePaymentMethods` + `paymentOptions` present for non-whitelisted, absent for whitelisted. |
| `check_payment_status` | poll ~19s | Confirmed ~19s long-poll, but critically: it returns `success: true` **even for a failed payment**. Outcome is on `data.status`. |
| `get_payment_options` | not mentioned | Returns `success: false` for the *valid business state* "no payment methods available" — not a tool error. |
| Polling windows | not specified | ~60s for a UPI app intent, ~300s for scan-QR, from `maxTimeToPollForInMs`. |
| Instamart product variants | `variations`/`spinIds` | Reference prose says `variations`; the recipe's code sample reads `.variants[0].spinId`. **Doc-internal conflict.** |

Confirmed unchanged from the brief: the ₹1000 Food cap, the ₹99 Instamart
minimum, non-idempotent order placement with check-then-retry, per-server
`confirm_order` argument contracts (Food `orderId`+`addressId`+`lat`+`lng`;
IM/Dineout `orderId`+`paasId`), one-session-per-user and sequential domain init,
the 10s floor on `track_*` polling, never asking for a UPI ID, and
`_meta.swiggy.deprecation` shipping in v1.1.

## Consequences

- The mock reproduces every deviation above; each has a pinned test in
  `test/envelope-quirks.test.ts`. If the mock ever gets "tidier", those fail.
- Where the docs conflict on an **input**, the mock accepts both spellings
  (`"COD"` and `"Cash"`). Where they conflict on **behaviour** (429 enforcement),
  the mock can do either and the client is built to handle both.
- `swiggy-kit`'s normalizer must not assume `data` is an object: `get_addresses`
  and `fetch_food_coupons` return bare arrays while `search_restaurants` returns
  `{restaurants: [...]}` — same server, same call shape.
