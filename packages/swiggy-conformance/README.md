# @bawarchi/swiggy-conformance

Checks `swiggy-mcp-mock` against **live Swiggy MCP** and reports every place they
disagree. Read-only, by construction.

The mock was built entirely from the published docs — docs that contradict
themselves in at least four places. Everything downstream (`swiggy-kit`,
`bawarchi-core`, the whole CI suite) is tested against that mock. If the mock is
wrong, we find out at staging, after building on it.

This harness closes that gap now, for the cost of one phone-OTP login.

## Safety

This talks to **production**, where a mutating call spends real money and sends
real food to a real address. So it is not merely careful — it is unable:

- An explicit **allowlist** of documented `read-only` tools. A tool that isn't on
  it cannot be called.
- An independent **denylist** of everything that mutates, checked *first*. A typo
  that wrongly allowlists `place_food_order` still cannot get a write through.
- Every live call goes through `assertReadOnly()`. There is no bypass.

Audit it yourself before running anything:

```bash
pnpm conformance:audit
```

That prints both lists and all 12 probes with their rationale, and touches no
network. The boundary is pinned by tests in `test/safety.test.ts` — including one
that simulates a mis-edited allowlist and asserts the write is still blocked.

Never called: `place_food_order`, `checkout`, `book_table`, `confirm_order`,
`check_payment_status`, any cart mutation, any coupon application, any address
change, `report_error`.

## Usage

```bash
# 1. Authenticate. Opens a browser for phone + OTP. Once per 5 days.
pnpm conformance:login

# 2. Compare.
pnpm conformance:run
```

Exit codes: `0` clean · `2` high-severity divergence · `3` inconclusive (nothing
ran) · `1` usage error.

That `3` matters: with a stale token every probe fails, the difference count is
legitimately zero, and a naive report would call that a pass. It doesn't.

## What it checks

**Tool inventory** — tools live exposes that the mock lacks, and (worse) tools
the mock invents that don't exist in production.

**Envelope shapes** — the structure of every response, compared field by field:

| Finding | Severity | Meaning |
| --- | --- | --- |
| `UNCONFIRMED_IN_LIVE` | high | The mock returns a field production doesn't. `swiggy-kit` could come to depend on something imaginary. |
| `TYPE_MISMATCH` | high | Same field, different type. Parsing breaks. |
| `MISSING_IN_MOCK` | medium | Production returns a field we ignore. Possibly useful data. |
| `OPTIONALITY_MISMATCH` | low | Presence differs — often just different catalogue data. |

**Error message text** — captured verbatim, because Swiggy ships no symbolic
`error.code` yet and the classifier in `swiggy-kit` has to pattern-match on this
string. Knowing the real wording is arguably the single most valuable output here.

The 12 probes are chosen to settle the open questions, not for coverage. The
sharpest ones:

- `search_menu` — do items really carry **either** `variations` **or**
  `variantsV2` and never both? Our cart pricing assumes it.
- `search_products` — is the key `variations` (reference) or `variants` (recipe)?
- `get_food_cart` — is `availablePaymentMethods` present, i.e. is this account
  UPI-whitelisted? That decides which of two documented shapes we get.
- `get_payment_options` — does an empty cart really return `success: false` for
  that valid business state?
- `get_food_orders` / `get_orders` — the exact shape the check-then-retry guard
  reads after a 5xx. Get this wrong and the guard is decorative.

## Golden fixtures

```bash
pnpm conformance:record
```

Records real production responses as **sanitized fixtures** in `fixtures/`, so
`swiggy-kit`'s normalizer can be tested against what Swiggy actually sends
rather than against our mock. Its correctness then depends on measurement, not
on anything we guessed.

The full `CallToolResult` is captured — content blocks *and* `structuredContent`
— because choosing the right delivery mode is part of the normalizer's job.

### How sanitization works

Shape extraction was safe by construction; fixtures cannot be, because a
normalizer test needs real values. So this is substitution plus verification:

1. Harvest every identifying value from the account's own responses — name,
   address lines and ids, phone, order ids, order history, and Swiggy's leaked
   `tid`/`sid`/`deviceId`.
2. Replace each with an obviously-fake placeholder, across `structuredContent`
   **and** the prose text, so the two stay consistent with each other.
3. Scan the finished fixture and **refuse to write** if anything survives.

Two rules that fell out of getting this wrong:

- **Geography is identifying, even in catalogue data.** Fixtures recorded from a
  real account return nearby restaurants, which discloses the user's city as
  surely as their address does. Place tokens are substituted everywhere.
- **A placeholder must not contain a real token.** The first attempt used
  "Bengaluru" as a fake city; it contains "Bengal" from a real "West Bengal"
  address, so substitution became self-defeating and the scanner correctly
  flagged it. Placeholders are now invented words — `Sampleton`, `Testcity`.

The scanner and the substituter share **one** token source, which makes a
reported leak unambiguous: it can only mean substitution failed, never a false
positive.

What is *not* redacted: public catalogue data — restaurant names, menu items,
prices, product listings. Not personal, and the most useful part of a fixture.

### Using them

```ts
import { loadFixtures, loadFixture } from '@bawarchi/swiggy-conformance';

const all = await loadFixtures();                     // every recording
const one = await loadFixture('food', 'get_addresses');
```

`test/fixtures.test.ts` runs a prototype of the three-step normalizer against
all 13 and asserts it extracts a payload from every one, picks the source
matching the recorded delivery mode, and never hands the envelope wrapper back
to the caller.

## Input schemas — the write path, verified

```bash
pnpm conformance:schemas
```

`tools/list` is **not** a tool call. It takes no arguments, mutates nothing, and
costs nothing — which means the *input* half of the write path is verifiable
read-only, even though its responses never will be.

That turned out to matter. The first capture found the mock had invented
`cartItems[].itemId` for `update_food_cart`; live wants `menu_item_id`. A caller
built against the mock would have had **every real call rejected**, and no
amount of response-shape conformance could have caught it, because that tool can
never be invoked against production.

Also found: `variants` entries are objects, not id strings; live accepts either
casing on every nested id (`variation_id` *and* `variationId`); `variantsV2`
requires both ids; Instamart's `check_payment_status` accepts the Food-style
`addressId`/`lat`/`lng` echo args too.

Two normalisations the differ needs, both learned the hard way:

- **`integer` is a narrowing of `number`.** Zod emits it for `.int()`. A stricter
  mock cannot let a caller build something live rejects, so that direction is
  not a divergence.
- **`$ref` must be inlined before comparing.** zod-to-json-schema deduplicates
  identical subschemas into JSON Pointers while Swiggy's are fully inlined, so
  without resolution every deduplicated field reads as `unknown` and flags high.

Captured schemas are committed to `schemas/` — public API definitions, no
personal data.

## Privacy

**Reports** record shapes and error text only. Values are discarded at extraction
time, so your home address cannot reach a report even by accident — it's a
property of `shapeOf()`, not a redaction pass. A test asserts it.

The one deliberate exception is `error.message`, which carries no user data and
which we specifically need.

**Fixtures** are sanitized as described above and committed deliberately —
review the diff before every commit; `test/fixtures.test.ts` guards them.

The access token is stored at `~/.config/bawarchi/swiggy-token.json`, mode
`0600`, outside the repo. Reports land in `reports/`, which is gitignored.

## Notes on Swiggy's OAuth

- **Dynamic Client Registration** (`POST /auth/register`) means no pre-provisioned
  client id — the harness registers itself.
- **PKCE S256**, loopback redirect on a fixed port (`http://localhost:7391/callback`)
  so the DCR-registered URI stays stable.
- **No refresh token in v1.0.** The 5-day access token *is* the session. When it
  expires you re-run `login` interactively. This is the constraint that threatens
  Bawarchi's scheduled ordering, and running this harness is where it stops being
  abstract.
- The docs show the token endpoint taking a **JSON** body, which is unusual —
  RFC 6749 specifies form encoding. The harness tries JSON, falls back to form,
  and tells you which worked. That answer is itself a conformance finding.

## Current result

Run of 2026-08-09, after folding every finding back into the mock:

```
food:      18 tools — exact match
instamart: 14 tools — exact match
probes compared: 11/12   (fetch_food_coupons: live account has no coupons)
differences: 0 high, 1 medium, 5 low
```

The remaining low/medium rows are catalogue sampling artifacts — live has a mix
of rated and unrated items, so optionality differs from our uniform seed data.

## Known live-server findings

Recorded as we hit them:

- **The documented envelope does not exist over MCP for most tools.** Text blocks
  carry prose; payloads arrive in `structuredContent`, unwrapped. Three Instamart
  tools do the opposite. See ADR 0005.
- **`get_food_cart` leaks the raw upstream response** on an empty cart —
  `statusCode`, `tid`, `sid`, `deviceId`. Internal fields, not an MCP contract.
- **Reference pages omit required parameters** — `fetch_food_coupons` needs
  `restaurantId` + `addressId`, `get_food_orders` needs `addressId`,
  `apply_food_coupon` takes `couponCode` not `code`.
- **`get_payment_options` returns success, not failure**, when no methods are
  available — the opposite of what its reference page states.
- **Five documented Instamart tools are not exposed**: `apply_coupon`,
  `list_coupons`, `create_address`, `delete_address`, `get_order_details`.

- `GET /.well-known/oauth-protected-resource` returns the Swiggy **homepage HTML**
  instead of RFC 9728 JSON. The authorization-server metadata document is fine.
- An invalid token produces
  `{"error": "invalid_token", "error_description": "Incorrect alg in MCP JWT"}` —
  useful input for the error classifier, and a slightly leaky message.

Both worth sending to `builders@swiggy.in`.
