# Swiggy MCP — issues found while building against production

Reported by a Swiggy Builders Club participant building **Bawarchi**, a WhatsApp
food agent. Everything here was measured against **production**
(`mcp.swiggy.com/food`, `/im`) with a real account in Noida, not inferred from
the reference pages.

Two OSS packages came out of this and both carry the findings as fixtures:
`swiggy-mcp-mock` (a local dev stub, which the docs recommend building and do
not ship) and `swiggy-conformance` (diffs the stub against live). Anything
marked **verified 2026-08-16** was re-measured on that date; the rest was
measured earlier in August and is recorded in the repository's ADR 0005 with
captured payloads. Provenance is given per item because some of these have
already moved once inside a week.

Reproduction for most items:

```bash
pnpm conformance:login     # OAuth, phone OTP
pnpm conformance:run       # response shapes
pnpm conformance:schemas   # tools/list input contracts
```

---

## 1. `search_restaurants` returns dishes, with no way to tell

**Severity: high — silent wrong data, and a wrong id that fails later.**
*Verified 2026-08-16, production, Food server.*

The same tool returns two unrelated row shapes for the same address, decided
only by the query, with no discriminator field:

```jsonc
// query: "chinese"
{ "id": "424706", "name": "Punjabi Angithi (Vegorama Group) (Ad)",
  "cuisines": ["North Indian","Chinese"], "avgRating": 4.2,
  "costForTwo": "₹300 for two", "areaName": "SECTOR 4 NOIDA",
  "deliveryTimeMinutes": 30 }

// query: "veg fried rice"   — same addressId, same tool
{ "id": "76987830", "name": "Veg Fried Rice", "cuisines": [] }
```

The second is a **menu item**, not a restaurant.

Two problems, and the quiet one is worse:

1. **The prose block renders dishes through the restaurant template anyway**, so
   `content[0].text` reads:

   ```
   Found 10 restaurants for "veg fried rice":
   1. Veg Fried Rice —  | undefined★ | ? min |  (ID: 76987830)
   ```

   That is the JavaScript literal `undefined` reaching text an agent may relay
   verbatim to a user. Ours did, because the alternative — filling in a name and
   rating that were not returned — is exactly what an agent must never do.

2. **`id` is a menu item id, not a restaurant id.** Passing it to
   `get_restaurant_menu` addresses something that does not exist. Nothing in the
   payload signals this, so the failure surfaces two calls later with no
   connection to its cause.

**Workaround, for anyone else hitting this:** call `search_menu` with the same
query. For a dish it returns exactly what `search_restaurants` omits — per item,
the `price`, the `restaurant_name` and the `restaurant_id`:

```jsonc
{ "name": "Veg Fried Rice", "price": 210, "menu_item_id": "88842677",
  "restaurant_id": "58216", "restaurant_name": "Biryani Mahal", "isVeg": true }
```

So the data exists and is correct; only `search_restaurants` answers a dish
query badly. That makes this a routing problem rather than a missing-data one,
which is why it is worth fixing rather than documenting.

**Suggested fix:** a `type` discriminator on the row (`"restaurant"` / `"dish"`),
or a separate `dishes` key, or simply have `search_restaurants` return the parent
restaurants of a dish match — it clearly knows them, since `search_menu` reports
them for the same query. Failing all of that, do not emit `undefined★` and
`? min` into prose: an absent field should be absent, not stringified.

---

## 2. `check_payment_status` returns `success: true` for a failed payment

**Severity: high — the obvious reading is wrong, and it is about money.**
*Measured 2026-08-09, Food and Instamart.*

The envelope reports whether the *status read* succeeded, not whether the
*payment* did. A terminal payment failure returns `success: true` with the real
outcome in `data.status`. Any integration branching on the envelope — which is
the natural thing to do, and what the field name invites — treats a failed
payment as a successful one.

**Suggested fix:** document this prominently, or return the payment outcome in a
field whose name cannot be mistaken for the transport result.

---

## 3. `pollingIntervalInMs` contradicts the documented rate limit

**Severity: high — following the server's own instruction breaches its own
limit.** *Verified 2026-08-16, Instamart checkout, live UPI QR flow.*

`checkout` returned `pollingIntervalInMs: 1000` with a QR window of ~300s.
Obeying it literally produces **~200 calls at ~43/min** for a single unpaid
order, against a documented budget of **70 req/min/user/server**. One person
paying for one order consumes most of the allowance, and any other activity for
that household during the payment breaches it.

Observed in our logs: 188 `check_payment_status` calls over 4m38s, each
returning in 200–450ms — so the ~19s server-side long poll described in the docs
did not occur either.

We floor the interval at 2.5s locally. **Suggested fix:** make
`pollingIntervalInMs` consistent with the rate limit, or exempt payment
status polling from it and say so.

---

## 4. Failures carry `structuredContent: {}` — present but empty

**Severity: medium — the natural success check is wrong.**
*Measured 2026-08-09; Instamart re-measured 2026-08-16, see item 5.*

A tool error returns `isError: true`, prose containing `Report ID: ERR-…` plus
two boilerplate lines, and `structuredContent` **present and empty**. So
`"structuredContent" in result` ⇒ success is false, and classifying on the whole
text matches "something went wrong" against everything.

**Suggested fix:** omit `structuredContent` on error, or include a machine-
readable error object rather than an empty one.

---

## 5. Delivery mode varies per tool, within one server

**Severity: medium — a normalizer must implement three paths.**
*Measured 2026-08-09; corrected 2026-08-16 when Instamart changed.*

Most tools put prose in `content[0].text` and the payload in `structuredContent`,
unwrapped. Three Instamart tools — `search_products`, `your_go_to_items`,
`get_cart` — instead put a `{success, data, message}` envelope in the text block
and send **no** `structuredContent`.

This moved once inside a week: as of 2026-08-16 Instamart ships both the
envelope and `structuredContent`, and its failures carry the whole envelope
inside `structuredContent` with `success: false`. Any client that pinned to the
earlier shape broke silently.

**Suggested fix:** one delivery mode across all tools, and a changelog or a
version marker when it changes.

---

## 6. Documented input contracts do not match live

**Severity: medium — every one of these is a rejected call.**
*From `tools/list`, which is not a tool call, so this is verifiable without
side effects — `pnpm conformance:schemas`.*

| Tool | Reference says | Live requires |
| --- | --- | --- |
| `fetch_food_coupons` | no parameters | `restaurantId`, `addressId` |
| `get_food_orders` | no parameters | `addressId` |
| `apply_food_coupon` | `code` | `couponCode`, `addressId` |
| `track_order` (IM) | `orderId` | `orderId`, `lat`, `lng` |
| `get_delivery_status` (IM) | `orderId` | `orderId`, `addressId` |
| `confirm_order` | Food needs `orderId`+`addressId`+`lat`+`lng` | only `orderId` required, on **both** servers |
| `track_food_order` | `orderId` required | `orderId` optional |
| `get_payment_options` | `success: false` when none available | `success: true` with `allMethods: []` |

This one cost us real time: our stub had invented `cartItems[].itemId` where live
wants `menu_item_id`. Every write call would have been rejected in production,
and we could not discover it by calling the tool, because calling it places an
order.

---

## 7. Instamart advertises 19 tools and exposes 14

**Severity: low — but it makes capability planning unreliable.**
*Measured 2026-08-09 via `tools/list`.*

Documented pages versus advertised counts: Food 18/17, Instamart 19/16, Dineout
11/10, and Instamart's live `tools/list` returns 14. The gaps are widget-only
tools (`get_food_delivery_status`, `get_delivery_status`) and gated ones
(`apply_coupon`, `list_coupons`), but nothing in the response says a tool is
gated rather than missing.

---

## 8. No symbolic error codes

**Severity: low, rising with scale.**

There is no `error.code`. Classification has to be done on `error.message` text
plus HTTP status, which means a copy edit on Swiggy's side is a behaviour change
on ours. The reference lists planned codes (`RESTAURANT_CLOSED`,
`ITEM_UNAVAILABLE`, `COUPON_INVALID`, …) that are not emitted today.

---

## 9. Shape details that cost integration time

**Severity: low individually; collectively the bulk of the work.**

- Lists are **keyed objects, never bare arrays**.
- `totalRatings`, `costForTwo`, `cartTotalAmount` are **strings**, and
  `cartTotalAmount` includes the rupee symbol (`"₹265"`).
- `inStock` is a **number**, not a boolean.
- snake_case sits beside camelCase in the same object (`menu_item_id`,
  `valid_addons`); nested ids accept either casing (`variation_id` *and*
  `variationId`).
- `search_menu` changes shape depending on whether it is scoped to a restaurant.
- `get_food_cart` on an **empty** cart returns Swiggy's raw upstream response,
  leaking `tid`, `sid` and `deviceId`, with no `items` key at all.
- Instamart cart items use `itemName`, `itemVariant`, `mrp` and
  `discountedFinalPrice` — none of which appear in the reference. We guessed
  `name` and `lineTotal`, and every line rendered as its `spinId` at ₹0 while
  the cart total came out correct, which is the hardest version of that bug to
  notice.

---

## 10. Refresh tokens are not implemented in v1.0

**Severity: informational, but it shapes every deployment.**

`/auth/token` handles `authorization_code` only. The 5-day access token *is* the
session, so a deployed integration must re-run the full phone-OTP authorization
roughly twice a week, by hand, forever. This is stated in the docs but its
operational weight is easy to miss when planning — it is the single largest
recurring cost of running against production.

**Suggested fix:** `refresh_token` grant, or a longer-lived service credential
for server-side integrations.

---

## What would help most

1. A **discriminator on `search_restaurants` rows** (item 1) — this is the one
   that produces wrong data rather than a failed call.
2. **One response envelope** across all tools, versioned (item 5).
3. **Reference pages regenerated from the live schemas** (item 6) — the input
   contracts are machine-checkable and currently disagree.
4. **Staging access**, so write paths can be exercised at all. Today
   `place_food_order`, `checkout` and `book_table` cannot be tested by anyone
   without spending real money, which is why our stub exists and why its input
   schemas were wrong until `tools/list` caught them.

Happy to share the conformance harness, the recorded fixtures, or a reproduction
for any of the above.
