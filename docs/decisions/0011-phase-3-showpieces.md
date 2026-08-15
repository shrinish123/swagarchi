# ADR 0011 — Phase 3: arithmetic the model is not allowed to do

**Status**: Accepted · **Date**: 2026-08-15

## Context

Four features that are meant to be demonstrated rather than merely shipped:
recipe-to-cart, cook-vs-order arbitrage, group ordering with settlement, and
elder-care. They look unrelated, and they share one property — each contains a
sum that a language model can produce a *plausible* answer to.

Plausible is the problem. A settlement three paise out, a per-serving cost that
forgot the basket makes four portions, a split that puts someone's main in a
different delivery from their drink: none of these look wrong on a phone
screen. They look like answers, and someone acts on them.

## Decisions

**The arithmetic lives in tested modules; the model calls them.** What the
model keeps is what it is genuinely better at — pulling an ingredient list out
of a badly-written recipe page, deciding what "dinner for four" means, choosing
between two paneer brands. It does not divide, allocate, or pack.

**Recipe planning never converts units.** Same rule as ADR 0010. "2 cups" of
milk against a pantry holding "1.5 l" is not a comparison we can make honestly,
so the ingredient is bought *with a note saying why* rather than skipped or
guessed at. Three outcomes only: in stock, short by a stated amount, or not
comparable.

One ordering subtlety, which a test caught: measurability is checked **before**
units. "A pinch of salt" has no unit, so a unit-first check classified it as a
mismatch and bought salt every time anyone made dal. Tracked-and-unmeasurable
is the single case where we assume the house has it — running out occasionally
beats a jar a week.

**Arbitrage corrects two errors that both push the same way.** Groceries are
divided across the servings they yield (a ₹400 basket for four is ₹100 a
portion, not ₹400 against one delivery), and pantry stock is credited, not
charged — the dal in the cupboard was already paid for. Both errors, left in,
make cooking look like the wrong answer.

It reports the saving and the time and **never prices the time**. A
rupees-per-hour constant we invented would be the load-bearing input to the
recommendation, and it is different for everyone. "₹180 for 40 minutes" is a
sentence a person can answer.

**Group splitting packs whole member baskets, never lines.** Two orders arrive
at different times; splitting someone's main from their drink means one turns
up cold and alone. So the packing unit is a member's subtotal, and a member who
alone exceeds ₹1000 is an error the household resolves — not something to be
clever about. First-fit-decreasing, chosen for determinism as much as for the
11/9 bound: a card that grouped people differently on re-run would be
untrustworthy.

**Settlement shares sum to exactly what was charged.** Largest-remainder
allocation, property-tested across awkward totals. Fees, taxes and discounts
share in proportion to what each person ordered — one rule for everything above
the item subtotals, because mixing equal-split delivery with proportional tax
produces a number nobody can reproduce. The charged total is passed in, never
recomputed, so a fee we did not model cannot silently vanish.

**Per-person UPI means settlement, not split payment.** Swiggy takes one
payment for one order. One person pays and the rest settle up; the tool
produces that list. NPCI compliance is unchanged — we still never ask anyone
for a VPA.

**Elder-care is an addressing feature, not a permission model.** This is the
decision worth the most: a proposal for a managed household binds to the
**caregiver's** `actorId`, exactly like every other proposal. The gate already
refuses anyone else's yes, the executor already charges the caregiver, and the
audit already records who authorised it. What was missing was a table of
labelled addresses — nothing else.

There is no dependent user row, no dependent phone number, and no way for the
dependent to approve anything. The genuinely new risk is *misdirection* — the
right food to the wrong door — which is why the label is required in the
proposal summary and therefore appears on the confirmation card above the
total.

**`recipe_read` is the only place a stranger's text decides what we connect
to**, so it carries real SSRF guards: scheme allowlist, DNS resolution with
every returned address checked against private/loopback/link-local ranges
(including `169.254.169.254`), redirects refused rather than re-validated, and
byte and time caps. The DNS-rebinding window between check and connect is
documented in the module rather than papered over; closing it needs an egress
proxy, which is the right answer for a multi-tenant deployment and overkill for
one household.

## Consequences

A split group order is **N sequential proposals**, not one. The gate binds one
token to one cart hash and spends it once — that is the property everything
else rests on, and bending it for group orders would be bending it for
everything. So the household is told up front that lunch will arrive as two
orders, and each is confirmed and placed in turn.

`group_plan` and `group_settle` are stateless. There is no group table, because
a group order is built inside one conversation and a table would need a
lifecycle nobody has asked for. The cost is that a group order interrupted by a
restart has to be re-stated.

The local tool surface is now fifteen tools. Worth watching: each is prompt
weight on every request, and `ToolSurfaceOptions.domains` already exists for
narrowing it per surface if a trigger does not need all of them.

## Alternatives rejected

**Let the model do the settlement.** It is the single most likely thing in this
product to be quietly wrong, and the person who re-adds it by hand and finds it
wrong stops trusting everything else.

**Convert units with a lookup table.** Cups-to-grams depends on the ingredient.
A table that is right for flour and wrong for rice is worse than refusing.

**Give the dependent a confirm button.** It would mean a second identity, a
second consent path, and a second thing to get wrong, to deliver a feature
nobody asked for — the caregiver is the one who wants control.

**Optimal bin-packing for the split.** Occasionally one fewer order, at the
cost of a grouping that can change between runs on the same input.
