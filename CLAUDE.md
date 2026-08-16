# Bawarchi — Swiggy MCP household food agent

> This file is the working brief. It has been **reconciled against the live
> Swiggy docs** (2026-08-09) — see `docs/decisions/0001-trust-live-docs-over-prompt.md`
> for every divergence from the original project brief. When the docs and this
> file conflict, fetch the live docs, trust them, and update this file.

## Context

Built for the [Swiggy Builders Club](https://mcp.swiggy.com/builders/). Strategy:
one consumer product (Bawarchi) plus two OSS infrastructure packages every other
builder in the program will need. **Engineering rigor — idempotency, confirmation
gates, regression testing — is the hiring signal. Reliability is a feature, not
polish.**

## The product

A personal food agent on WhatsApp that runs a household's food life on Swiggy.
Thesis: today every food decision starts with a human opening an app; Bawarchi
inverts it — the agent initiates, the human approves with one tap. Every feature
is a different trigger feeding one brain and one confirm loop.

- Pantry levels → Instamart restock proposal
- Clock → weekday tiffin rotation (cuisine variety, price cap)
- Pasted recipe / reel link → ingredients-to-cart (minus what's in the pantry)
- Any food request → cook-vs-order arbitrage
- Group thread → merged group order, cart splitting, per-person UPI
- Calendar → context-triggered dinner timing
- Dineout cancellation → waitlist ping (**deferred**, needs Swiggy's blessing)
- Elder-care mode → manage a second household remotely, my confirm + my payment

**Hard rule: no order is ever placed without an explicit user "yes".** Enforced
in code by a gate the executor cannot bypass — never only in the prompt.

## Repo layout

```
bawarchi/
├── packages/
│   ├── swiggy-mcp-mock/     # OSS #1 — localhost mock of the Swiggy MCP servers  [done]
│   ├── swiggy-conformance/  # private tooling — diffs the mock vs live Swiggy    [done]
│   ├── swiggy-kit/          # OSS #2 — typed client, normalizer, guards          [done]
│   └── bawarchi-core/       # the product                                        [after]
├── docs/decisions/        # ADRs — every non-obvious choice
└── docs/vendor/           # verbatim Swiggy docs snapshot + per-page split
```

## Toolchain

Node 22.17.1 at `~/.local/opt/node-v22.17.1-linux-x64` (on PATH via `~/.bashrc`),
pnpm 9.15.4 via corepack. TypeScript strict + `noUncheckedIndexedAccess` +
`exactOptionalPropertyTypes`. Vitest. See ADR 0003.

```bash
pnpm install
pnpm test          # vitest, whole workspace
pnpm typecheck
pnpm lint
```

## Swiggy MCP — the contract that matters

Three servers over streamable HTTP, OAuth 2.1 + PKCE (S256), one token across
all three. India-only (AWS Mumbai). Live reference:
`https://mcp.swiggy.com/builders/llms-full.txt` (**not** under `/docs/`).

**Endpoints**: `POST mcp.swiggy.com/food`, `/im`, `/dineout`.

**Getting access** — production is live and self-serve *today*: Dynamic Client
Registration + phone-OTP OAuth, no application needed (that is the *consumer*
path — real orders, real money). The gated thing is **staging**
(`mcp-staging.swiggy.com`, seeded data, no real orders), which requires applying
with a video of a working integration. Swiggy's own guidance for that stage:
"Wire Swiggy MCP into your agent against a **local dev stub**" — they recommend a
mock and do not ship one. Run `pnpm conformance:login`
to get a token.

**Tool counts** (documented pages / advertised on index): Food 18/17,
Instamart 19/16, Dineout 11/10. The gaps are widget-only tools
(`get_food_delivery_status`, `get_delivery_status`) and gated ones
(`apply_coupon`, `list_coupons`).

### Auth

- Access token lives **5 days**; user session 30 days idle sliding; auth code
  120s single-use.
- **Refresh tokens are NOT wired in v1.0.** `/auth/token` only handles
  `authorization_code`. The 5-day token *is* the session — on 401, re-run the
  full authorization flow. Never retry with the same token.
- 401 also surfaces as JSON-RPC `-32001`. 419 = session revoked. 403 = scope.

### Response shapes — MEASURED, not documented

The documented `{success, data, message}` envelope is Swiggy's **internal HTTP
shape**. Over MCP most tools do not send it. Verified against live production
2026-08-09; full detail in `docs/decisions/0005-real-mcp-response-shape.md`.

> **Corrected 2026-08-16** (see ADR 0005). Instamart now ships the envelope
> **and** `structuredContent` on every tool, and its failures carry the whole
> envelope in `structuredContent` — present and non-empty, with
> `success: false` inside. Re-run `pnpm conformance:run` before trusting any
> shape below; this table has already moved once inside a week.

**Delivery mode varies per tool**, including within one server:

- **structured** (most tools): `content[0].text` is *prose*; `structuredContent`
  holds the payload, unwrapped — no `success`, no `data`.
- **envelope** (Instamart `search_products`, `your_go_to_items`, `get_cart`):
  `{success,data,message}` JSON in the text block, **no** `structuredContent`.

A normalizer must do all three steps: `structuredContent` → else JSON-parse the
text and unwrap → else treat the text as prose.

Shapes that catch people out: lists are keyed objects never bare arrays;
`totalRatings`/`costForTwo`/`cartTotalAmount` are strings; `inStock` is a number;
snake_case sits beside camelCase (`menu_item_id`, `valid_addons`); `search_menu`
changes shape depending on whether it is scoped to a restaurant; `get_food_cart`
leaks `tid`/`sid`/`deviceId` on an empty cart; fields are omitted rather than
nulled; `check_payment_status` returns `success: true` on a **failed** payment —
read `data.status`.

**Where the reference pages are wrong** (all measured):
`get_payment_options` returns success with `allMethods: []` when nothing is
available, not `success:false` · `fetch_food_coupons` requires
`restaurantId`+`addressId` · `get_food_orders` requires `addressId` ·
`apply_food_coupon` takes `couponCode` not `code` · `confirm_order` requires only
`orderId` on both servers · Instamart exposes **14** tools, not 19.

**Failures** look different again, and this is the one that catches people:
`isError: true`, `structuredContent: {}` (present but EMPTY), and prose carrying
`Report ID: ERR-…` plus two boilerplate lines. So "structuredContent exists ⇒
success" is wrong, and classifying on the whole text matches "something went
wrong" on everything. `@bawarchi/swiggy-kit`'s `normalize()` handles all of it.

**Tool inputs are verifiable read-only.** `tools/list` is not a tool call, so
`pnpm conformance:schemas` covers the input side of write tools we can never
invoke. It found the mock had invented `cartItems[].itemId` where live wants
`menu_item_id` — every real call would have been rejected. Live also accepts
either casing on nested ids (`variation_id` *and* `variationId`).

Run `pnpm conformance:run` (responses), `pnpm conformance:schemas` (inputs), and
`pnpm conformance:record` (refresh golden fixtures) after any Swiggy change.

### Errors

No symbolic `error.code` yet — classify by `error.message` text + HTTP status.
Buckets: 401/-32001 → re-auth · 400 `Invalid…`/`Missing…` → fix args, don't retry ·
504 or "timeout" → backoff · 502/503 → backoff · 200 + `success:false` → domain
failure, mostly terminal, surface it · 500/-32603 → backoff once, then
`report_error`.

Planned codes (**not emitted today**): `RESTAURANT_CLOSED`, `ITEM_UNAVAILABLE`,
`COUPON_INVALID`, `COUPON_REQUIRES_ONLINE_PAYMENT`, `ITEM_OUT_OF_STOCK`,
`CART_EXPIRED`, `ADDRESS_NOT_SERVICEABLE`, `MIN_ORDER_NOT_MET`, `SLOT_UNAVAILABLE`,
`RATE_LIMITED`, `UPSTREAM_TIMEOUT`, …

### Idempotency — the moat

`place_food_order`, `checkout`, `book_table` are **NOT idempotent**. On 5xx or
network error: wait 2–5s → call `get_food_orders` / `get_orders` /
`get_booking_status` → only retry if the order didn't land. **Never blind-retry.**

Safe to retry: pure reads, cart mutations, coupon application, tracking.

Backoff: 500ms base, ×2, jitter. The docs conflict on the cap (reference says 5
retries to 8s; ship-to-production shows 4 attempts). Use **4 attempts within a
30s wall-clock budget** for user-facing flows. Honour `Retry-After` on 429 —
don't stack it on exponential backoff.

### Rate limits

70 req/min/user/server, 30/min for writes, 2× burst in a 10s window.
`X-RateLimit-*` on responses, `429` + `Retry-After` when throttled. (Docs conflict
on whether this is live in v1.0 — build for it either way.)

- **One persistent session per user.** Never reconnect per call.
- **Initialize domains sequentially.** Parallel `/food` + `/im` + `/dineout` init
  triples auth events and is the #1 cause of rate-limit breaches.
- Stop all connection attempts immediately on a block.
- Never poll `track_*` faster than every 10s.

### Carts

- Food cart binds to **one restaurant**; switching flushes it silently — **you**
  must warn the user. ₹1000 hard cap on placement.
- Instamart cart binds to the **delivery address**; `clear_cart` before switching.
  ₹99 minimum.
- Carts are per-server and have a TTL → `CART_EXPIRED` means rebuild + re-confirm.
- **Never cache cart state.** Always `get_*_cart` before mutating or confirming —
  the user may have edited in the Swiggy app between turns.

### UPI payment (shared across all three servers)

`get_payment_options` → place-order (`paymentMethod:"UPI"` + `intentApp` |
`generateUPIQR`) → order enters `PENDING_PAYMENT` with `paasId` + `orderId` +
`bridgeUrl` → `check_payment_status` (long-poll, server holds ~19s) →
`confirm_order`.

Headless (us): share `data.bridgeUrl` — a scan-or-tap page, present for both the
app-intent and QR picks. Drive our own capped poll honouring
`pollingIntervalInMs` and `maxTimeToPollForInMs` (~60s app intent, ~300s QR).
Call `confirm_order` once on success-if-not-confirmed, or once at the cap.

**`confirm_order` args differ per server:**

| Server | Place-order | `confirm_order` args |
| --- | --- | --- |
| Food | `place_food_order` | `orderId` + `addressId` + `lat` + `lng` (**no** `paasId`) |
| Instamart | `checkout` | `orderId` + `paasId` |
| Dineout | `book_table` | `orderId` + `paasId` (needs `create_cart` → `cartKey` first) |

Food's `check_payment_status` must **also** echo `orderId` + `addressId` + `lat` +
`lng` — without them the server cannot reconcile and the order stays `pending`
even after a successful payment.

Terminal statuses: `success`/`paid` (usually auto-confirmed) · `failed` (retry via
a fresh `get_payment_options`) · `cancelled` · `cart_changed` (NOT a payment
failure — cart moved, order not placed) · `refund-initiated` (**never confirm**,
never retry).

**NPCI compliance: never ask the user for a UPI ID / VPA.**

### Payment method naming

The reference documents `"UPI"` and `"Cash"`; the recipes still pass `"COD"`.
Accept both, canonicalise to `"Cash"`.

### Observability & compliance

Log every call as
`{ts, level, event:"mcp_tool_call", tool, user_id_hash(sha256), session_id, duration_ms, status}`.
Swiggy support traces by **session id** — log it, never full bodies in plaintext.
Hash user ids at rest (DPDP). No analytics/training on Swiggy data. Pre-wire
alerting on `_meta.swiggy.deprecation` (ships v1.1).

## WhatsApp layer — Kapso

[docs.kapso.ai](https://docs.kapso.ai) (fetch `/llms.txt`). Official Meta Cloud
API wrapper. Dev on Kapso Sandbox: register the phone number, activate with a
6-char code, route inbound to a webhook; no templates, registered numbers only.
`@kapso/cli` (Node ≥ 20.19); `@kapso/whatsapp-cloud-api` with
`baseUrl: "https://api.kapso.ai/meta/whatsapp"` + `KAPSO_API_KEY`. Verify webhook
signatures. Interactive buttons/lists are the confirm UI.

**Meta 24-hour rule**: free-form replies only within 24h of the user's last
message; proactive pings outside it need approved UTILITY templates. Put message
senders behind an interface now — `SandboxSender` today, `TemplateSender` later.

## Build phases

**Phase 1 — spine.** Mock server ✅ → conformance harness ✅ → golden fixtures ✅ →
`swiggy-kit` ✅ (normalizer, classifier, generated tool types, session/quota/retry,
`placeOrderSafely`, `runPaymentFlow`) → `bawarchi-core`: confirmation gate ✅,
trajectory linter ✅, agent loop ✅, state ✅, executor ✅, WhatsApp adapter ✅
(`pnpm --filter @bawarchi/core serve`) → trigger engine ✅ → **next**: the live
sandbox run (needs account actions only a human can do — see
`SANDBOX-SETUP.txt`), then Phase 3.

Observability is now structural rather than aspirational: every Swiggy call
writes a `tool_calls` row carrying the hashed household id, taken from an
`AsyncLocalStorage` actor scope so `SwiggyCall` never had to grow a logging
parameter. Trajectories append to redacted JSONL (`BAWARCHI_TRAJECTORY_FILE`);
the in-memory window is bounded so a long-lived process does not leak. CI
(`.github/workflows/ci.yml`) runs build → typecheck → lint → test on every push.
`pnpm --filter @bawarchi/core reconcile` works the indeterminate-order queue —
the one thing in this system only a person can close.

`OrderExecutor` is the only token-to-order path — gate-wrapped cart re-read,
payment options, order-history baseline, `placeOrderSafely`, bridgeUrl handoff,
`runPaymentFlow`, one confirm. It emits structured events/outcomes and holds no
user-facing wording; surfaces render. Shared by chat and (later) the trigger
engine, so there is exactly one placement path. See ADR 0008 — which also
records the R1 rework: the linter now requires confirmation *before* the order
call and an execution event *somewhere* in the run, matching how the gate
really emits.

The WhatsApp edge (`src/whatsapp/`): HMAC-verified webhook (raw body, timing-
safe) → `InboundRouter`, the **only** caller of `gate.confirm()`. Dedupe by
provider message id runs before anything else — WhatsApp redelivers on any
non-2xx, and a replayed "yes" must not order twice. Buttons carry the proposal
id (`bawarchi_confirm:<id>`); bare text "yes" counts only when a proposal is
pending; "yes but…" goes back to the agent. Every fixed user-facing string
lives in `src/whatsapp/copy.ts` (wording = product decision — change it there,
nowhere else). Senders sit behind `MessageSender` for the 24h-rule split. See
ADR 0009.

The agent loop runs behind a **provider port** (`src/provider/`) and imports no
vendor SDK. `BAWARCHI_PROVIDER` selects: **OpenAI by default**, Groq (the same
adapter at a different host — it speaks Chat Completions), or Anthropic (still
wired, no longer default). See ADR 0012.

**The model has no tool that spends money** — reads and cart edits only, plus
`propose_order`, which asks a human and ends the turn. Placement and the whole
payment sequence are executor-owned and sit behind a runtime denylist consulted
at dispatch, not just an omission from the tool list. That property is
provider-independent and the tests now assert it against the port. See ADR 0006.

Three mappings in the OpenAI adapter carry real risk and are handled explicitly:
tool arguments arrive as a **JSON string** (malformed JSON is surfaced as the
call's input, never thrown — an attempted call on a forbidden tool is what the
denylist exists to catch); context exhaustion is an **HTTP 400, not a finish
reason**; and tool calls can arrive with `finish_reason: "stop"`, so the
presence of calls decides, not the reason.

State is SQLite via Drizzle (`openDatabase`, `BawarchiStore`). Two constraints
shape it: **identity is a peppered hash everywhere except one sealed column** —
`actorId` is already a digest by the time the agent or gate sees it — and
**`tool_calls` has no column for a payload**, so the no-bodies-in-logs rule is
structural. Proposals persist so a confirmation tapped after a restart still
works; the store is *synchronous* because the gate's single-use token check
must not contain a suspension point. See ADR 0007.

Set `BAWARCHI_ID_PEPPER` and `BAWARCHI_DB_KEY` (both 32 bytes, base64) — the
process refuses to start without them, on purpose.

**Grounding.** The system prompt forbids stating anything that did not come from
a tool result — names, prices, ratings, distances. This is not decoration: the
first real-model run invented three restaurants with fake ratings and prices,
in fluent Hinglish, while every test passed (a stubbed model cannot exhibit
"makes it up instead of calling the tool"). Our own prompt was partly at fault —
it asked for "three options with the price" and never said where they must come
from. `pnpm --filter @bawarchi/core smoke` runs a real model against the mock
and prints every call, which is the only thing that catches this class. See
ADR 0013.

**Phase 2 — triggers.** ✅ Pantry manifest CRUD via chat (`pantry_*` local
tools) → daily check → low-stock proposal → one-tap confirm → Instamart order.
Tiffin mode (weekday 12:15, cuisine rotation on the job row, price cap).
Scheduling from chat via `trigger_*` + `address_remember`. See ADR 0010.

Each surface runs on **its own narrowed tool surface** (`src/surfaces.ts`): chat
holds all 38 tools because a person can ask for anything; a pantry check holds
Instamart plus three pantry tools (12 tools, −75% of the catalogue); tiffin holds
Food only (13 tools, −43%). The reason is reachability more than tokens — a
headless restock should not be able to reach `household_unlink`, and "the gate
would catch it" is the wrong thing to rely on when nobody is watching. Cost: three
cache prefixes instead of one, which is why surfaces are a fixed named set rather
than computed per turn.

`TriggerEngine` holds **no executor and no gate** — a trigger's job ends at the
confirmation card, and the tap comes back through the ordinary webhook to the
one placement path. The trigger decides *whether* (an integer comparison, before
any token is spent); the model decides *what*. Job claiming is a single atomic
`UPDATE`, and the next slot is armed even when a run fails.

Outside Meta's 24-hour window a trigger does **not** propose: a template cannot
carry reply buttons, so `ServiceWindowSender` sends a nudge, the reply reopens
the window, and the card is built then with fresh prices. With no approved
template configured the send is suppressed, never downgraded to free-form text.

Pantry quantities are **tenths of a unit as integers** — same rule as paise —
and no unit conversion is ever attempted.

**Phase 3 — showpieces.** ✅ Recipe-to-cart, cook-vs-order arbitrage, group
order with splitting across the ₹1000 cap and per-person settlement, elder-care.
See ADR 0011.

The through-line: **each of these contains a sum a model can get plausibly
wrong**, so the arithmetic lives in tested modules and the model calls them. It
keeps what it is better at — reading an ingredient list off a bad recipe page,
deciding what "dinner for four" means.

- `kitchen/recipe.ts` — ingredients minus pantry. Never converts units;
  measurability is checked *before* units, or "a pinch of salt" buys salt.
- `kitchen/arbitrage.ts` — divides the basket across the servings it yields and
  credits pantry stock. Reports saving and time; never prices the time.
- `kitchen/fetch-page.ts` — the one place a stranger's text picks our
  destination. Scheme allowlist, every resolved address checked against
  private/loopback/link-local, redirects refused, byte and time caps.
- `group/split.ts` — first-fit-decreasing over *whole member baskets*, so
  nobody's main and drink land in different deliveries. Deterministic.
- `group/settle.ts` — largest-remainder; shares sum to exactly what was charged.
  Fees and discounts share proportionally. Per-person UPI = settlement, not
  split payment (Swiggy takes one payment).
- `care/tools.ts` — elder-care is an **addressing** feature, not a permission
  model. Proposals bind to the caregiver's `actorId`, so the gate already
  refused everyone else. The label must appear in the proposal summary, because
  the mistake this feature makes is right food, wrong door.

A split group order is **N sequential proposals** — the gate binds one token to
one cart and spends it once, and that is not bent for group orders.

**Phase 4 — deferred.** Dineout waitlist (needs Swiggy's emailed blessing),
calendar trigger, Bolna voice surface.

## Engineering standards

- TypeScript strict; Zod at every external boundary (Swiggy responses, Kapso
  webhooks, LLM outputs).
- Vitest; the replay harness runs in CI on every commit; mock determinism.
- Small commits, conventional messages; an ADR for every non-obvious choice.
- Secrets via env only; never log tokens or plaintext user ids.
- Both OSS packages get real READMEs. `swiggy-kit`'s leads with the
  envelope-inconsistency table — it doubles as advocacy.

## Working agreement

- **Ask before product decisions** (message wording, feature scope).
- **Don't ask before standard engineering decisions** — record them as ADRs.
