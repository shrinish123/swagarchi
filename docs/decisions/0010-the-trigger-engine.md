# ADR 0010 — The trigger engine: the clock as an input, on the same rails

**Status**: Accepted · **Date**: 2026-08-15

## Context

Phase 2 is the first feature where nobody is holding a phone. A pantry check
fires at 08:00 and decides, unprompted, that the household should spend money.
Every safety property built so far was designed against a human who had just
typed something; this is the first caller that is a clock.

The temptation is a second pipeline — the trigger builds a cart, places the
order, tells the user afterwards. That is also the design that turns one
confirmation gate into two code paths to audit, and eventually into one path
that confirms and one that forgot to.

## Decisions

**A trigger's job ends at the confirmation card.** `TriggerEngine` holds an
agent, a store, and a sender. It is given **no executor and no gate**. It
builds a brief, runs a headless agent turn, and sends the same card the chat
path sends, carrying the same `bawarchi_confirm:<proposalId>` button. The tap
comes back through the ordinary webhook, is confirmed by `InboundRouter` —
still the only caller of `gate.confirm()` — and is executed by the one
`OrderExecutor`. A pantry proposal confirmed at 09:00 and a chat proposal
confirmed at 21:00 travel identical code from the tap onwards. This is what
pulling the executor out of the WhatsApp adapter in ADR 0008 was for.

**The trigger decides *whether*; the model decides *what*.** "Is anything
below its threshold" is a comparison between two integer columns and is made
in `plan()`, before a token is spent. Most mornings the answer is no and the
run costs one query. The model is only involved once there is something to
build, and it is handed a brief rather than asked to work out whether the
household needs groceries.

**Quantities are tenths of a unit, as integers**, for the same reason money is
paise. No unit conversion is ever attempted: a threshold is only compared
against a quantity in its own row, because converting packets to kilograms is
a guess and a guess here reorders the wrong amount.

**Claiming a job is one statement.** `UPDATE … WHERE id = ? AND (claimed_at IS
NULL OR claimed_at < ?)`. SQLite applies it atomically, so a second claimant
sees zero changed rows. A read-then-write would leave a window where both
callers believe they own the run, and a double-fired trigger is a second
confirmation card for an order the household already has coming. Claims older
than ten minutes are reclaimable, so a process that dies mid-run does not wedge
the job forever.

**The next slot is armed whatever happened** — including on failure. A job that
silently stopped rescheduling is the worst outcome available here, because
nothing surfaces it until someone goes hungry.

**Outside the 24-hour window, a trigger does not propose at all.** Meta allows
only approved UTILITY templates outside the service window, and **a template
cannot carry reply buttons unless the approved template declares them**. So
`ServiceWindowSender` sends a nudge inviting a reply; the reply reopens the
window and the ordinary card path runs with fresh prices. This is not a
workaround for the constraint — a proposal minted at 06:00 and tapped at noon
would have expired anyway, and re-reading the cart at the moment of interest is
exactly what the gate wants. With no template configured the send is
**suppressed**, not downgraded to free-form text, which Meta would reject.

**Local tools have no user parameter.** The pantry and schedule tools take the
household from an `AsyncLocalStorage` scope established by the router or the
engine, so the model cannot name a household — mistakenly or otherwise. A call
arriving with no scope throws rather than guessing. The same scope is what lets
`tool_calls` rows carry a hashed user id without widening `SwiggyCall` to
thread a logging concern through the money path.

**Variety is enforced in code.** The tiffin rotation index lives on the job row
and advances only when a proposal actually went out, so a shut restaurant does
not cost a cuisine its turn. A model asked to "vary the cuisine" varies it for
one turn and drifts back; the same biryani every Tuesday trains the household
to ignore the card, which is worse than no suggestion at all.

## Consequences

Triggers run sequentially within a tick. Two triggers for one household racing
to build a cart would fight over the same server-side cart, and the second
would propose whatever the first left behind.

`address_remember` is now on the critical path: with no default address every
trigger skips. The prompt is explicit that this must be sorted in the same turn
as setting up a routine, rather than leaving something that silently does
nothing.

The engine has no idea whether the household ever answered. A proposal that
expires unanswered is swept by the housekeeping timer and nothing chases it.
Deliberate for now — a nagging food agent is worse than a quiet one — but it
means "did the tiffin card work" is only answerable from the trajectory.

## Alternatives rejected

**Let the trigger place the order and report afterwards.** Breaks the one rule
the product has. A sleeping household cannot consent.

**Cron strings on the job row.** Every trigger this product has is "weekdays at
12:15" shaped. A parser and a dependency for expressiveness nobody needs.

**Pre-build the cart before the nudge, outside the window.** The cart would be
hours stale by the time anyone tapped, and the gate would correctly refuse it —
after having spent the tokens.
