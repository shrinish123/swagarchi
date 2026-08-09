# @bawarchi/core

Bawarchi's agent spine. Right now: the confirmation gate.

## The rule

**No order is placed without an explicit human yes.**

That rule cannot live in a system prompt. An LLM under pressure will talk
itself past any instruction, and here the cost is a real person's money and
food they did not ask for. So it lives in code, as the only path to a mutating
call.

## How it holds

**A token cannot be forged.** `ConfirmationToken` carries a private symbol only
`gate.ts` can attach. The realistic threat isn't malice — it's a model or a
refactor constructing something token-shaped because the type looked
satisfiable. A hand-made object with every field correct still fails.

**A token is minted only by human assent.** `confirm()` takes an `Assent` and
refuses anything not unambiguously affirmative. The agent loop never calls it;
the inbound-message handler does. The model proposes, the human decides, the
executor acts — three separate paths.

**The gate re-reads the cart itself.** It does not trust a hash handed to it.
Between "may I?" and "doing it" the user may have edited the cart in the Swiggy
app, an item may have gone out of stock, or a price may have moved. The gate
fetches current state and compares.

```ts
const proposal = gate.propose(createProposal({ id, kind: 'food_order', summary, cart, now }));

// …user taps. This runs in the message handler, not the agent loop.
const confirmed = gate.confirm(proposal.id, readButton(buttonId));
if (!confirmed.ok) return askAgain(confirmed.reason);

const result = await gate.execute(
  confirmed.token,
  () => readCartFromSwiggy(),        // the gate calls this, not you
  () => placeOrderSafely({ ... }),
);

switch (result.status) {
  case 'executed': return tellUser(result.value);
  case 'stale':    return reProposeWithNewCart();   // never place
  case 'refused':  return explain(result.reason);
}
```

## What counts as yes

Buttons are unambiguous and preferred. Free text exists because people type
"yes" instead of tapping, and refusing that would be obtuse — but the parser is
deliberately narrow, and **ambiguity is a no**.

| Input | Result |
| --- | --- |
| `yes`, `ok`, `sure`, `go ahead`, `haan`, `kar do` | affirmative |
| `no`, `not now`, `cancel`, `nahi`, `later` | negative |
| `yes but make it two` | **unclear** — the thing being consented to changed |
| `sure, add a coke` | **unclear** |
| `yes if it is under 300` | **unclear** |
| `yes I ordered from there last week` | **unclear** |

A change request that starts with "yes" is not consent to the cart as proposed.
Ordering on it would deliver the wrong thing.

## Cart hashing

The hash covers restaurant/address, line ids, quantities, per-line prices, the
total, and **variant and addon ids**. That last one matters: same money,
different food is still a different order, and a hash over the total alone
would let a variant swap through.

It deliberately ignores line ordering and option ordering, so Swiggy returning
items in a different sequence doesn't fire the gate. A gate that cries wolf
gets routed around.

Money is converted to **paise at the edge** and compared as integers. Floats do
not belong in a payment path.

## Refusals are not failures

`execute()` returns a discriminated result, so the caller has to handle each:

- `stale` — the cart moved. Re-propose. Do **not** place.
- `cart-unavailable` — we could not read the cart, so we cannot know it is
  unchanged. Not knowing is not the same as unchanged.
- `token-spent` — already used. An agent re-running its plan lands here.
- `token-expired` — consent was to a moment, not an open mandate.

## Only the person asked may answer

`confirm()` takes an `actorId` and checks it *before* parsing the assent, so a
stranger's "yes" is never even considered — and their "no" cannot reject
somebody else's proposal either.

This looks redundant in a one-to-one chat. It is not: group ordering (T11) puts
several people in one thread, and without the binding any member could confirm
a proposal that spends the proposer's money.

## Trajectory invariants

Every rule this product cares about is a statement about a *sequence*, not
about any single call. Unit tests cannot see across a whole run, and nobody
catches a reordering by reading logs. So a run emits a trajectory, and
`checkInvariants` reads it back as a linter.

| Rule | Catches | Severity |
| --- | --- | --- |
| `ORDER_WITHOUT_CONFIRMATION` | a placement with no executed proposal behind it | critical |
| `CONFIRMATION_WITHOUT_FRESH_CART_READ` | confirming against a remembered cart | critical |
| `BLIND_RETRY_AFTER_PLACEMENT_FAILURE` | retrying a placement without checking whether it landed | critical |
| `FOOD_CART_CAP_EXCEEDED` | attempting a Food order at or above ₹1000 | critical |
| `RESTAURANT_SWITCH_WITHOUT_WARNING` | flushing a non-empty cart without telling the user | critical |
| `INSTAMART_MINIMUM_NOT_MET` | checkout under ₹99 | warning |
| `TRACK_POLLED_TOO_FAST` | polling tracking inside the 10s floor | warning |

```ts
const recorder = new TrajectoryRecorder(runId);
// …the run happens, recording as it goes
const violations = checkInvariants(recorder.trajectory);
if (!passesInvariants(recorder.trajectory)) throw new Error(formatViolations(violations));
```

Trajectories serialise to JSONL — one event per line, greppable and appendable,
which matters when the artefact you are debugging is a production incident. A
replayed trajectory is checked exactly as a live one is, so a recorded
regression becomes a permanent test.

The negative tests matter as much as the positive ones. A checker that fires on
correct runs gets disabled, and then it protects nothing — so there are
explicit cases for a legitimate retry that *did* check first, a terminal
failure followed by a fresh attempt, a switch that *was* warned about, and an
order just under the cap.

## Audit

Every proposal, confirmation, execution and refusal is recorded, including the
**evidence** for the yes — the button id or the literal text. "The model
thought it was fine" is not an acceptable answer to "why was this ordered".

## Status

| Piece | State |
| --- | --- |
| Confirmation gate | ✅ 26 unit tests + 8 against the mock |
| Actor binding | ✅ only the person asked may answer |
| Proposal model + cart hashing | ✅ |
| Assent parsing (English + Hinglish) | ✅ |
| Swiggy cart → snapshot | ✅ Food and Instamart |
| Trajectory recorder + invariant checker | ✅ 7 rules, 19 tests |
| Agent loop (Claude tool use) | ⏳ |
| Trigger engine (cron + events) | ⏳ |
| State (SQLite/Drizzle) | ⏳ |
| WhatsApp adapter (Kapso) | ⏳ |
