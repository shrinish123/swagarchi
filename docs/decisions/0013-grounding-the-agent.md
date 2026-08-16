# ADR 0013 — Grounding: nothing gets said that a tool did not return

**Status**: Accepted · **Date**: 2026-08-16

## Context

The first time a real model drove the loop — o4-mini against the mock Swiggy,
via the new provider port — it produced this, in fluent Hinglish, in the
product's house style:

> 1. Sizzled @ Koramangala (4.2★, 2.1 km) – Veg Thali ₹199
> 2. Rolls Guru (4.0★, 1.8 km) – Paneer Roll + Coke ₹155
> 3. Goli Vada Pav (3.9★, 1.5 km) – 4 Vada Pav + Masala Chai ₹140

None of those restaurants exist. The mock seeds Meghana Foods, Nagarjuna,
Brahmin's Coffee Bar, Punjab Grill and three others. The ratings, the
distances, and every price were invented. Across three runs it invented three
different sets — and in one of them it *had* called `search_restaurants` first
and fabricated anyway.

Every test in the suite passed throughout. They could not have caught this:
each one scripts a model that answers correctly by construction, so "the model
makes something up instead of calling the tool" is precisely the failure mode
a stubbed model cannot exhibit.

## Decisions

**The system prompt now forbids stating anything that did not come from a tool
result**, in its own section near the top: restaurant names, opening status,
menu contents, prices, distances, delivery times. An empty search is to be
reported as empty and retried with a different query, not filled in.

**The instruction is worded strongest around price**, because a price is the
one fabrication the household immediately acts on.

**We also fixed our own contribution to it.** The WhatsApp section said:

> When you present options, three at most, one line each, with the price.

That tells the model to produce three priced options and never says where they
must come from — so the cheapest way to satisfy it is to invent three. It now
reads "three at most — *from what the tools actually returned* — one line each,
with the price." The model was following instructions; the instructions were
incomplete.

**A smoke script is kept in the repo** (`pnpm --filter @bawarchi/core smoke`):
a real model, the real loop, the mock Swiggy. It prints every Swiggy call with
its result, so a fabricated name is visible as a name that never appeared in a
tool result. It is a script rather than a test because it spends tokens and is
non-deterministic — but the class of bug it catches is invisible to everything
that stubs the model.

## Consequences

After the change, the same prompt produced a search for "thali" (empty), a
retry on "North Indian" (found Meghana Foods), a menu read, and two real dishes
at their real prices — `Chicken Biryani ₹349`, which matches the seed exactly.
A full run then reached `propose_order` with a card reading **₹405** against
the model's stated ₹349: the gate priced the cart from what the server holds,
which is the whole reason `propose_order` takes no prices.

**Grounding is prompt-enforced, not structurally enforced.** Unlike the
confirmation rule — which lives in `gate.ts` because a prompt can be argued
past — there is no code-level way to stop a model naming a restaurant it
invented. What *is* structural is that the invention cannot reach an order: the
cart is read from the server, the card is priced from that read, and the gate
re-reads before executing. A fabricated restaurant produces a bad suggestion,
never a bad charge.

**o4-mini also over-asks.** It reliably stops to confirm sides and quantities
the prompt already tells it to decide ("make the small calls yourself"). Not
addressed here — it is a tuning matter, and worth re-measuring before writing
more prompt against it.

## Alternatives rejected

**Validate the model's prose against tool results in code.** Would mean
parsing free text for restaurant names and prices and diffing them against the
session's tool results — a fragile check that would fire on paraphrase and miss
anything worded around it, to defend a path that cannot reach money anyway.

**Switch models.** The failure was substantially our prompt's doing; changing
model without fixing the instruction would have moved the symptom around and
left the same hole for the next model.
