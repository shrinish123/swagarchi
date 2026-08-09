# ADR 0009 — The WhatsApp edge: one router, one copy file, dedupe first

**Status**: Accepted · **Date**: 2026-08-10

## Context

The last unwired edge of the confirm loop: WhatsApp in, WhatsApp out, via
Kapso's Meta Cloud API proxy. This is the surface where a human's tap becomes
a gate token, so its design questions are all trust questions.

Kapso facts the code is built against (fetched from docs.kapso.ai, not
recalled): HMAC-SHA256 over the **raw** body in `X-Webhook-Signature`; event
name in `X-Webhook-Event`; inbound messages arrive as
`whatsapp.message.received` with the sender in `message.from`, text in
`message.text.body`, button replies in `message.interactive.button_reply`;
outbound sends go through `@kapso/whatsapp-cloud-api`'s `sendText` /
`sendInteractiveButtons` against `app.kapso.ai/api/meta/`.

## Decisions

**The router is the only caller of `gate.confirm()`.** The separation the gate
was designed around — the model proposes, a human decides, the executor acts —
is only real if exactly one code path turns messages into tokens. That path is
`InboundRouter.settle()`. The agent cannot reach it; nothing in its tool
surface mints tokens.

**Dedupe runs before anything with a side effect.** WhatsApp redelivers on any
non-2xx response, and a redelivered "yes" processed twice is a second order.
The provider message id is checked first, and the webhook acks 200
immediately after verification — slow handling would only cause redeliveries,
and at-most-once processing is already guaranteed by the dedupe plus the
durable proposal store.

**Buttons carry the proposal id.** `bawarchi_confirm:<proposalId>` — so a tap
answers a *specific* card, not "whatever is pending now". The classification
still goes through `readButton` on the prefix, so assent parsing stays in one
module; a button id we never minted is never consent and falls through to the
agent, letting the conversation recover instead of dying silently.

**Bare text "yes" is assent only when a proposal is pending.** With nothing
outstanding, "yes" is conversation and goes to the agent. A qualified yes —
"yes but make it two" — is already `unclear` by the assent rules, keeps the
proposal pending, and goes to the agent as a change request.

**Every fixed string lives in `copy.ts`.** Wording is a product decision under
the working agreement; concentrating it in one reviewable file is what makes
that reviewable at all. The strings shipped are drafts and are flagged as such
in the file header. The agent's conversational replies are the model's own and
are governed by the system prompt instead.

**Replies use the webhook's own phone number.** The sealed column exists for
*proactive* sends (triggers, Phase 2); a reply already holds the number the
user just wrote from. So the router touches no sealed data, and unsealing
stays confined to where it is genuinely needed.

**Conversation history is two-tier.** Anthropic-format history (tool blocks
included) lives in memory per user; the durable text log in SQLite is the
restart fallback. Tool-use blocks lost on restart cost nothing irreplaceable —
carts are never cached, so the model re-reads state from the server anyway.
Persisting full Anthropic message arrays would have meant storing Swiggy
payloads embedded in tool results, which the schema deliberately has no place
for.

**The composition root reads as the security argument.** `serve.ts` wires
identity secrets → database → durable store → audited gate → agent (cannot
buy) → executor (can, behind the gate) → router (only confirmer) → verified
webhook, in that order, once, from env. The mandatory observability line
(tool, session id, duration, status, no bodies) is emitted from the session's
`onToolCall` hook, so it exists by construction.

## Consequences

A restart mid-payment loses the in-flight poll (tokens are memory-only by
ADR 0007). The order row is already written before the poll starts; the
payment either auto-reconciles server-side or surfaces on the reconcile queue.
Acceptable for the sandbox; revisit if it bites.

Group ordering (T11) will need `wrong-actor` messaging and per-member cards;
the router already refuses a stranger's tap and says so, which is the hard
part.

`readText`'s Hinglish affirmatives ("haan", "kar do") are load-bearing at this
edge now — they were tested in isolation before; the router tests exercise
them end to end.

## Alternatives rejected

**Confirm inside the agent loop when the user says yes.** Erases the entire
separation; the model would decide what counts as consent.

**Process the webhook before acking.** An execution that takes 90 seconds
(payment poll) would time out the delivery and trigger redeliveries of the
very message that started it.

**Persist Anthropic histories.** Stores Swiggy response payloads by the back
door and couples the schema to the SDK's message format.
