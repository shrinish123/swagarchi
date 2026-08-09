# ADR 0006 — The model's tool surface excludes the purchase path

**Status**: Accepted · **Date**: 2026-08-10

## Context

The brief's one inviolable rule is that no order is placed without an explicit
user "yes", enforced by a gate the executor cannot bypass. ADR-worthy question:
where does the gate actually sit relative to the model?

The obvious design is to give the model the full Swiggy tool set and put an
approval check in front of the mutating calls — the standard human-in-the-loop
shape, and one the SDK's tool runner supports directly through its per-turn
hooks. It has a real weakness. The check and the capability live in the same
place, so the rule holds only as long as every future edit to the dispatch path
remembers it. A tool added next month is exposed by default and gated only if
someone thinks to gate it. The failure is silent and it costs a stranger money.

There is a second reason to look harder. `place_food_order`, `checkout`, and
`book_table` are not idempotent (CLAUDE.md, "Idempotency — the moat"). A model
that can call them can also *retry* them, and a blind retry after a 5xx is how
a household gets two dinners. `placeOrderSafely` exists precisely because that
sequence needs check-then-retry rather than backoff, and it is not a sequence
a model should be improvising inside a tool loop.

## Decision

**The model is never given a tool that spends money.** Its surface is reads,
cart edits, and one tool — `propose_order` — that asks a human.

Three things follow.

**Cart edits stay on the model's side.** They mutate server state, but nothing
is charged and everything is reversible, so the cost of the model getting them
wrong is a wrong cart, which the user then sees on the confirmation card. That
is the line: reversible-and-visible is the model's, irreversible-and-financial
is not.

**The payment reads are forbidden too.** `get_payment_options` and
`check_payment_status` are pure reads, so they look harmless. They are steps in
a sequence `runPaymentFlow` owns end to end, including a capped long-poll and a
single terminal `confirm_order`. A model interleaving with a live poll is a
model driving a payment. Same for `report_error`, which files a real ticket with
Swiggy support.

**`propose_order` takes no cart contents.** The model names which cart it means
and writes the one-line summary the user reads; Bawarchi reads the cart from the
server at that moment, prices it, and hashes it. Consent binds to what the
server holds, not to what the model believes it holds — the same reason the gate
re-reads the cart again before executing.

Enforcement is two independent barriers, not one:

1. Forbidden tools are absent from the `tools` array the model ever sees.
2. `assertDispatchable` consults a denylist at call time, keyed on the bare
   tool name. It does not trust the exposure list it was handed.

Barrier 2 is what makes barrier 1 safe to edit. A tool wrongly added to
`READ_TOOLS` fails at construction; a tool name the model invents or is talked
into by an injected instruction fails at dispatch and is recorded as an attempt.

## Consequences

The loop is hand-written rather than delegated to the SDK's tool runner. The
runner's hooks would have covered the approval gate, and this is a real cost —
a beta helper maintained by Anthropic, replaced by ~200 lines we own. It buys
one thing: the loop *is* the audit boundary, so the denylist check, the
trajectory emission, and the hard stop on `propose_order` are all visible in one
readable function instead of distributed across callbacks. Given that this is
the file a Swiggy reviewer would open first, legibility won.

The model cannot complete an order end to end, so it cannot be evaluated on
that. It can be evaluated on everything up to the proposal, which is where its
judgment actually is.

Prompt weight goes up: the descriptions are verbatim Swiggy text, and the 21
exposed tools measure ~29.6k characters, roughly 8.2k tokens. Scoping to one
server cuts that to ~6.0k tokens (Food) or ~2.2k (Instamart). Both numbers are
paid once — the tool block carries a cache breakpoint, and since the catalogue
and system prompt are identical for every household, that prefix is written
once and read by every user thereafter.

Anything the model is *not* allowed to do had to be said truthfully in the
system prompt as well. Not as enforcement — the prompt enforces nothing — but
because a model that believes it can place orders will tell the user it has.

## Alternatives rejected

**Tool runner with an approval hook.** Gate and capability in one place; the
next tool added is exposed by default. Rejected on the reasoning above.

**Expose placement, wrap it in `placeOrderSafely`.** Fixes double-ordering,
not consent. The model could still place an order nobody agreed to, correctly
and exactly once.

**Let the model pass the cart contents to `propose_order`.** Saves one read.
It also means the user confirms a description the model wrote from memory,
which is the specific failure the cart hash exists to catch.
