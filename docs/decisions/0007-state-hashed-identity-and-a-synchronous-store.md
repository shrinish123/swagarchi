# ADR 0007 — Hashed identity, and a store that is synchronous on purpose

**Status**: Accepted · **Date**: 2026-08-10

## Context

The gate kept proposals in a `Map`. That is correct until the process
restarts, and a WhatsApp agent restarts constantly — deploys, crashes, a
container recycling. The failure it produces is specific and bad: the user
reads a confirmation card, puts the phone down, taps yes four minutes later,
and gets "unknown-proposal". The order they wanted does not happen, and the
audit trail for the one they were offered is gone too.

So proposals need to persist. Two decisions fell out of that, and both are the
kind that are cheap now and near-impossible to retrofit.

## Decision 1 — the store is synchronous, and that is the requirement

`ConfirmationGate.execute` reads its single-use token and deletes it. Those two
operations must not be separated by a suspension point: if two taps arrive in
the same tick and either can read a live token before the other deletes it,
both place the order.

An async store opens exactly that gap. So `ProposalStore` is a **synchronous**
interface, and better-sqlite3 was chosen over an async driver for that reason
rather than for convenience.

This is asserted, not assumed. `state.test.ts` fires two concurrent `execute`
calls and requires exactly one placement — and the test was verified
non-vacuous by injecting an `await` between the read and the delete, which
makes it report two.

One nuance worth writing down, because it is easy to get wrong in either
direction: an `await` *before* the read is harmless. Both callers suspend at
the same point, resumptions are ordered, and the first one still reads and
deletes in one uninterrupted slice — injecting a suspension there leaves the
test passing. It is specifically the read→delete gap that must stay closed.
A future maintainer reading "no awaits in execute" as the rule would be
following a superstition; the real rule is narrower and is in the comment.

**Tokens are not persisted.** A token is minted and spent inside one webhook
handler, so durability buys nothing, while a token that outlived the process
would be a bearer credential sitting in a table — and a crash mid-execute would
leave it spendable. In memory it dies with the process, which is the direction
we want to fail in.

## Decision 2 — identity is a hash everywhere but one column

A WhatsApp identity *is* a phone number: personal data under the DPDP Act, and
simultaneously the only way to send a message. Those pull apart, so they are
stored apart.

- **Every key, join, index, and log line holds a peppered SHA-256.** The
  `actorId` the agent and gate handle is already that digest — the raw number
  never travels past `rememberUser`.
- **The number itself is AES-256-GCM sealed**, in one column, opened only when
  handing it to the sender. Fresh IV per seal, so the column is not a lookup
  table for anyone who can guess a number and seal it themselves.

The pepper is load-bearing rather than decorative: ten digits is a 10^10 search
space, so a bare SHA-256 of a phone number is reversible in seconds and would
be pseudonymisation in name only. It is also separate from the encryption key,
so the two rotate independently — rotating the pepper re-keys every user, and
that should not be forced by a routine key rotation.

`loadIdentitySecrets` throws when either secret is missing rather than
defaulting. A default pepper produces a system that looks pseudonymised and is
not, which is worse than one that refuses to start.

A test scans every text column of every table for the digits after a full
round of activity, and requires zero hits.

## Decision 3 — Swiggy payloads are not stored

`tool_calls` records `{tool, domain, status, duration, attempts, session_id,
error_code, report_id}` and has nowhere to put a request or a response. That is
the observability line the brief draws, and it is enforced by the schema rather
than by discipline: there is no `body` column to fill in.

The one place user content is stored is `messages`, because an agent with no
memory of the last message is not an agent. `purgeMessagesBefore` exists so it
does not accumulate indefinitely, and it leaves the audit tables alone.

`orders.swiggy_order_id` is nullable, deliberately. `placeOrderSafely` can
return `indeterminate` — the call failed and the check could not establish
whether the order landed. `NOT NULL` would force a lie into the row.
`unreconciledOrders()` is the queue a human works, and it exists because
storing `indeterminate` without surfacing it would be pointless.

## Consequences

The gate now writes status transitions through `transition()` rather than
assigning `proposal.status`. That is not cosmetic: with a persistent store a
bare assignment updates nothing, silently, and the proposal reverts on the next
read. The method exists to make that failure impossible to write by accident.

`MemoryProposalStore` remains the default, so the existing gate tests and the
agent tests run unchanged and fast.

Migrations are drizzle-kit-generated, committed, and applied by
`openDatabase()` at startup — a deploy never runs drizzle-kit. The `drizzle/`
folder ships in the package `files`.

One household per database file. Not multi-tenant, and pretending otherwise
would buy complexity nobody has asked for.

## Alternatives rejected

**Persist proposals, keep an async driver, accept the race.** The race places a
duplicate order. This is the single failure the whole product is built to
prevent.

**Store the phone number in the clear and rely on filesystem permissions.**
One misconfigured backup away from a breach, and it puts a phone number in
every foreign key and log line, where redaction has to be remembered rather
than structural.

**Derive the encryption key from the pepper.** Fewer secrets to manage, but it
couples key rotation to identity rotation — rotating a leaked encryption key
would re-key every user and orphan their history.
