# ADR 0008 — One executor for every surface, and a linter that matches the gate

**Status**: Accepted · **Date**: 2026-08-10

## Context

After the gate says yes, somebody has to actually spend the money: read the
payment options, baseline the order history, place with the check-then-retry
guard, hand the user the payment link, drive the poll, confirm exactly once.
The question was where that pipeline lives. Folding it into the WhatsApp
adapter was the path of least resistance — the adapter holds the token, the
adapter talks to the user.

## Decision 1 — the executor is its own module

`OrderExecutor` owns token-to-order, and nothing else does. Two reasons.

**The trigger engine runs the same pipeline.** A pantry proposal confirmed at
9am and a chat order confirmed at 9pm must not have two placement paths that
can drift apart — the whole reliability argument rests on there being one path,
tested once, hardened once. (Same reasoning that made the gate a module.)

**No wording lives in it.** The executor emits structured events
(`payment-link`, placement progress, payment progress) and a structured
outcome; the surface that owns the conversation renders them. Message wording
is a product decision, and burying strings three calls deep inside a payment
pipeline is how wording stops being decidable. The adapter — the piece that
does own wording — comes next and will ask before phrasing anything
user-facing.

Shape notes, each load-bearing:

- The gate wraps the whole pipeline: `execute()` hands `readCart` and
  `perform` to `ConfirmationGate.execute`, so a drifted cart or a spent token
  means **zero** Swiggy write calls. Asserted by test: the drift case's call
  log is exactly `['get_food_cart']`.
- The order-history baseline is read *before* placing, and an unreadable
  baseline aborts the run. Without it, verification cannot tell "our order
  landed" from "their order from yesterday", which converts every retriable
  placement failure into `indeterminate`. Refusing to start blind is cheaper
  than starting blind.
- `placed-despite-error` surfaces as `placed-payment-unknown`: the order
  exists but the UPI handoff died with the failed response, so we cannot drive
  payment and say so, rather than guessing.
- Every placement that happened gets an order row — even when the payment then
  failed — because the row records a placement, not a happy ending.
  `indeterminate` rows carry no order id, because there genuinely isn't one.
- Default UPI pick is scan-QR: the bridgeUrl is a tap-or-scan page either way,
  and the QR pick buys the ~5-minute polling window instead of ~1 minute. On
  WhatsApp the user taps the link, so the longer window is pure slack.

## Decision 2 — R1 now matches how the gate actually emits

Wiring the executor's trajectory recording exposed a defect in the invariant
checker: R1 (`ORDER_WITHOUT_CONFIRMATION`) required an **execution** event
before the order call, but the gate records `executed` only after `perform()`
returns. A fully legitimate run — confirm, place, executed — would have been
flagged. The linter encoded a sequence the system never produces, and its
green results to date were green because no test recorded a real gated
placement end to end.

R1 is now two checks that match reality:

1. At the order call: a **confirmation** must precede it. Consent is the thing
   that must come first, and consent is the confirmation, not the execution.
2. After the loop: a run containing placements and confirmations but **no
   execution event at all** is flagged — the placement went around the gate,
   because the gate always records an execution outcome when it runs.

The pre-existing negative tests still pass unchanged: an unconfirmed placement
trips check 1, a confirmed-but-never-executed run trips check 2. What changed
is that the true positive — the sequence the executor actually produces — now
passes, and the mock integration test asserts it end to end.

## Also in this change

`ProposedAction` gained `addressId`. The executor needs it for the cart
re-read, the order-history baseline, and placement, and by execution time the
only thing any surface holds is the proposal id — so the address the user
approved is part of the proposal, not looked up again at execution. Migration
`0001` adds the column; it runs back-to-back with `0000` on every fresh file,
before any insert, so SQLite's no-NOT-NULL-on-populated-tables rule is never
hit (nothing has shipped; no populated database exists).

Root `pnpm typecheck` now runs the root tsconfig as well as the per-package
ones. The per-package configs cover `src/` only, so test files were never
typechecked — which is exactly how a required-field change reached a runtime
`NOT NULL` failure instead of a compile error. It also surfaced two dormant
type errors in existing tests the same day, which is the argument for it.

## Alternatives rejected

**Pipeline inside the WhatsApp adapter.** Phase 2 would either duplicate it or
grow an awkward adapter-to-adapter call. Both drift.

**Wording inside the executor.** Every future surface (voice is on the
roadmap) would inherit WhatsApp's phrasing or fork the pipeline.

**Leaving R1 as it was and recording a synthetic `execution` event before the
placement.** Makes the trajectory lie so the linter can stay wrong. The
trajectory is the audit trail; it records what happened, and the rules bend to
reality, not the reverse.
