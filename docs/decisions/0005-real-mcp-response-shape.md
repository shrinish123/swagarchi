# ADR 0005 — What Swiggy MCP actually returns (measured, not documented)

**Status**: Accepted · **Date**: 2026-08-09 · **Supersedes part of ADR 0002**

## Context

The first conformance run against live production failed immediately:

```
✗ food/get_addresses — Unexpected token 'F', "Found 2 sa"... is not valid JSON
```

The mock, and ADR 0002's envelope-delivery decision, assumed real MCP servers put
the documented `{success, data, message}` JSON in the text content block. They do
not. Everything below is **measured against `mcp.swiggy.com`**, not read from docs.

## Finding 1 — the documented envelope is Swiggy's *internal HTTP* shape

Over MCP, most tools return:

- `content[0].text` — **prose written for the LLM**, including display
  instructions and a `⚠️ A rich UI widget may be shown…` notice
- `structuredContent` — the actual payload, **not** wrapped in `{success, data}`

`get_addresses` returns `structuredContent` of
`{addresses: [...], total, pagination: {...}}` — not the bare array the recipe
implies, and not wrapped in an envelope at all.

## Finding 2 — delivery mode varies **per tool**, even within one server

This is the real envelope inconsistency, and it is worse than the documented one.

| Tool | Server | `content[0].text` | `structuredContent` |
| --- | --- | --- | --- |
| `get_addresses` | food | prose | ✅ present |
| `search_restaurants` | food | prose | ✅ present |
| `get_restaurant_menu` | food | prose | ✅ present |
| `search_menu` | food | prose | ✅ present |
| `fetch_food_coupons` | food | prose | ✅ present (`{}` when zero) |
| `get_food_cart` | food | prose | ✅ present |
| `get_food_orders` | food | prose | ✅ present |
| `get_payment_options` | food | prose | ✅ present |
| `get_addresses` | instamart | prose | ✅ present |
| `get_orders` | instamart | prose | ✅ present |
| **`search_products`** | instamart | **`{success,data,message}` JSON** | ❌ **absent** |
| **`your_go_to_items`** | instamart | **`{success,data,message}` JSON** | ❌ **absent** |
| **`get_cart`** | instamart | **`{success,data,message}` JSON** | ❌ **absent** |

So a client cannot pick one strategy. `swiggy-kit`'s normalizer must:

1. use `structuredContent` when present;
2. else try to `JSON.parse` the text block and unwrap `{success, data}`;
3. else treat the text as prose and surface it as a message.

## Finding 3 — `get_food_cart` leaks the raw upstream response

An empty Food cart returns:

```
{ statusCode, statusMessage, statusTitle, ctaText, ctaAction, data: null,
  errorCodes, tid, sid, deviceId, successful, addressId }
```

`tid` / `sid` / `deviceId` / `statusCode` are Swiggy's internal HTTP fields, not
an MCP contract. Nothing in the docs mentions them. Treat as unstable.

## Finding 4 — undocumented required parameters

The live `inputSchema` disagrees with the reference pages:

| Tool | Docs say | Live requires |
| --- | --- | --- |
| `fetch_food_coupons` | no parameters | **`restaurantId`, `addressId`** |
| `get_food_orders` | no parameters | **`addressId`** (+ optional `activeOnly`) |
| `apply_food_coupon` | `code` | **`couponCode`, `addressId`** (+ `cartId`) |
| `confirm_order` | Food: `orderId`+`addressId`+`lat`+`lng` required | only **`orderId`** required; the rest optional — **on both servers**, so the documented per-server split is softer than claimed |
| `track_order` (IM) | `orderId` | **`orderId`, `lat`, `lng`** |
| `get_delivery_status` (IM) | `orderId` | **`orderId`, `addressId`** |
| `track_food_order` | `orderId` required | `orderId` **optional** |
| `get_addresses` | no parameters | optional `page`, `pageSize` |
| `update_food_cart` | — | extra optional `cutleryOptIn` |
| `report_error` | — | requires `tool`, `errorMessage` |

## Finding 5 — Instamart exposes 14 tools, not 19

Documented but **absent from the live server**: `apply_coupon`, `list_coupons`
(both gated), `create_address`, `delete_address`, `get_order_details`.

Food matches exactly at 18 — our tool list was right, including the widget-only
`get_food_delivery_status` the index omits.

## Finding 6 — field names differ substantially

Real vs what the mock invented, for the read path:

- `search_restaurants[]`: `avgRating` (not `rating`), `totalRatings` **string**,
  `costForTwo` **string**, `areaName`, `deliveryTimeMinutes`, plus `offer`,
  `imageUrl`, `deliveryTimeRange`
- `get_restaurant_menu`: categories keyed `title` + `categoryId`;
  item `inStock` is a **number**, not a boolean
- `search_menu[]`: **snake_case** `menu_item_id`, `restaurant_id`,
  `restaurant_name`; `rating` is a **string**; no variant data in the list at all
- `get_addresses[]`: `addressLine`, `addressTag`, `addressCategory`, masked
  `phoneNumber` — no `label`, no `area`/`city`/`pincode`
- Instamart variations: price is a nested `{mrp, offerPrice, unitLevelPrice}`;
  stock is `isInStockAndAvailable`; plus `rating{value,count}`, `sla{value,unit}`,
  `vegClassifier`, `maxQuantity`, `maxQuantityMessage`
- Instamart `get_cart`: `cartTotalAmount` **string**, `cartAbsent` boolean,
  `billBreakdown.{lineItems, toPay:{label,value}}`

Order ids are plain numeric strings; address ids are opaque
(`d1l27cgfop9jb6or1hag`) — not the `addr_01H…` shape the docs use in examples.

## Decision

1. **Delivery mode becomes a per-tool property of the mock**, driven by a table
   derived from the measurements above. Handlers keep returning one internal
   envelope type; the renderer decides whether that becomes prose +
   `structuredContent` or JSON-in-text.
2. **Reverse ADR 0002's default.** Text-block JSON is not the faithful choice; it
   is only correct for three Instamart tools. Faithfulness now means per-tool.
3. **The mock's seed catalogue keeps its own ids and content** but adopts the real
   *field names, types, and nesting*. Values were never the point; shapes are.
4. Payload shapes for tools we cannot reach read-only (cart mutation, order
   placement, payment) stay docs-derived and are **marked unverified** in code.

## Consequences

- `swiggy-kit`'s normalizer has a much harder job than the docs implied, and now
  has a measured spec to implement against. This is the single most valuable
  output of the harness.
- Anything the mock asserts about the write path is still unverified. That gap
  closes only with staging access.
- Several findings are worth reporting to Swiggy: the `get_food_cart` internal
  leak, the RFC 9728 metadata endpoint returning HTML, the reference pages
  omitting required parameters, and documented-but-absent Instamart tools.

---

## Correction, 2026-08-16 — the shape moved, and the harness cried wolf

A conformance run against production, one week after the measurements above,
returned **7 high-severity divergences**. Two things came out of chasing them
down, and the second matters more than the first.

### 1. Instamart did not "move to structured" — it started sending both

The finding as first read was that `search_products`, `your_go_to_items` and
`get_cart` had moved from `envelope` to `structured`. That was wrong, and the
corrected measurement is:

| | `content[0].text` | `structuredContent` |
| --- | --- | --- |
| Food success | prose | payload, unwrapped |
| Food failure | prose + Report ID | `{}` — present but empty |
| Instamart success | envelope JSON | payload, unwrapped |
| Instamart failure | envelope JSON + `reportId`/`reportHint` | **the whole envelope** |

So: **every** Instamart tool now ships the envelope *and* a structured payload,
not three of them shipping the envelope alone. The two carry different shapes
for the same response — the text block is wrapped, `structuredContent` is not.

The sharpest consequence is on failures. This ADR's original headline was that
`structuredContent` is present-but-empty on failure, so presence cannot mean
success. On Instamart it is now present, **non-empty**, and contains
`success: false`. The rule is not just unsafe; it is confidently wrong.

`normalize()` needed no change for any of this — it checks `isError` first,
then `structuredContent`, then the envelope, and the new shapes fall out
correctly. One gap did surface: Instamart carries `reportId` as a **top-level
envelope field** rather than in the prose, so the parser never saw it and every
Instamart failure lost the id Swiggy support traces by. Fixed.

### 2. Absence is not provable from a single sample — the harness was wrong

Of the 7 high-severity findings, **6 were false alarms**, all the same shape:
the mock models something the live sample happened not to contain.

- `subcategories` — real, on 2 of 20 categories across four live menus.
- `similarProducts` — real, returned for `paneer` and not for `milk`.
- Five `search_menu` fields — the probe hit the *scoped* variant, which this
  ADR already documents as returning a different shape.

Acting on any of them would have deleted correctly-modelled production
behaviour. The cause was the severity table: `FICTIONAL_IN_MOCK` was `high`,
and it is the one finding built entirely on **absence**. One request proves a
field exists; it can never prove one does not, because the field may be
conditional on the query, the account, the catalogue, or the variant.

So `FICTIONAL_IN_MOCK` is now `medium` — investigate with more samples, never
fail a build. `TYPE_MISMATCH` stays `high`: both sides had the field and
disagreed about its type, which is provable from one sample and is what
actually breaks parsing. Two probe queries were also changed to exercise the
conditional branches they were meant to check.

### What was actually fixed in the mock

Delivery split by server and outcome; the coupon response reshaped to
`coupon_sections`/`summary`; pagination (`hasMore`, `nextOffset`,
`totalRestaurants`/`totalItems`) added to both searches; `veg` added to
restaurants, which live returns and nothing downstream could previously filter
on. Fixtures re-recorded. Conformance: **0 high**, stable across repeated runs.

### The standing lesson

The envelope table in `swiggy-kit`'s README is dated for a reason. It moved
within a week, silently, and only a scheduled comparison against production
caught it. Do not hard-code a per-tool delivery mode — including the modes in
this ADR.
