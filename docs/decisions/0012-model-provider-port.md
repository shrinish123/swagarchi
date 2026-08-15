# ADR 0012 — A provider port, and OpenAI as the default

**Status**: Accepted · **Date**: 2026-08-16 · **Supersedes part of ADR 0006**

## Context

The agent loop is where this product's safety properties are enforced: the
denylist is consulted at dispatch, `propose_order` ends the turn, every call
lands in the trajectory, and the model never holds a tool that spends money.
None of that is about a vendor. All of it was written against one vendor's
JSON — `Anthropic.MessageParam`, `stop_reason`, content blocks — which meant
changing model meant editing the loop that enforces the rules.

That is the wrong thing to have to touch, and the requirement to move to OpenAI
(with Groq to follow) made it concrete rather than theoretical.

## Decisions

**The loop talks to `ModelProvider`, not to an SDK.** Six methods' worth of
surface: a system prompt, neutral tool specs, a neutral message list, and a
response carrying text, tool calls, a normalised stop reason, and usage.
`agent.ts` no longer imports any vendor package.

**One deliberate escape hatch: an opaque `raw` on every assistant turn.**
Providers differ in ways that genuinely matter — Anthropic rejects a
conversation whose thinking blocks were edited or dropped; OpenAI matches a
tool result to its call by an id that lives on the assistant message. Rather
than model either in the port, the loop stores whatever the provider handed
back and replays it untouched. The loop keeps what it needs; the provider keeps
what only it understands.

**Stop reasons are normalised into six the loop actually branches on** —
`end`, `tools`, `truncated`, `context_exceeded`, `refusal`, `pause`. They are
separate rather than an ok/error split because each leads somewhere different:
`truncated` means raise the output cap, `context_exceeded` means the history is
too long and raising the cap cannot help, `refusal` means nothing usable was
produced at all.

**Cache breakpoints are *not* in the port.** Anthropic wants explicit
`cache_control` markers; OpenAI caches long stable prefixes on its own. An
abstraction over both would be a wrong model of each, so `tools.ts` stopped
placing the marker and each adapter does its own caching. What survives in the
shared layer is the *ordering* the caching depends on — system prompt first,
frozen tool catalogue next, volatile content last.

**Groq is not a second adapter.** It serves the same Chat Completions shape, so
`groqProvider` is `OpenAiProvider` with a different base URL. That is the whole
reason the port is shaped around Chat Completions rather than something more
abstract: the second provider cost a base URL and a default model name.

**Three mappings in the OpenAI adapter carry the real risk**, and each is
handled explicitly rather than left to look obvious:

- **Tool arguments arrive as a JSON string.** A model emitting malformed JSON
  is a normal event, so the call is surfaced *with* its parse failure as the
  argument rather than thrown. A throw would erase the fact that a call was
  attempted — and an attempted call on a forbidden tool is precisely what the
  denylist and the trajectory exist to catch.
- **Context exhaustion is an HTTP 400, not a finish reason.** Left unmapped it
  reads as "the API is broken", and the surface then tells the household to try
  again, which cannot work. It is translated back into `context_exceeded`.
- **Tool calls can arrive with `finish_reason: "stop"`.** Trusting the reason
  alone would silently drop them, so the presence of calls decides.

**OpenAI is the default; Anthropic stays wired.** `BAWARCHI_PROVIDER` selects,
and `providerFromEnv` is the only place that branches — a provider is a
dependency like the database, not a conditional in the middle of the
composition root. The Anthropic adapter was kept rather than deleted because it
is the implementation the loop was originally proven against: keeping it
runnable makes "did the loop break, or did the provider?" answerable by
changing one environment variable.

## Consequences

**ADR 0006 still holds, and is now provider-independent.** The model has no
tool that spends money; placement and payment sit behind a runtime denylist
consulted at dispatch. Those properties moved with the loop, and the tests that
assert them are now written against the port — which is the honest place for
them, since none of them were ever about Anthropic.

`agent.test.ts` scripts a provider instead of vendor JSON. Three tests that had
been asserting cache markers, the system role, and thinking-block replay moved
to `provider.test.ts`, where they belong: those are adapter behaviour, and
keeping them in the loop's suite was quietly claiming the loop owned them.

**Effort no longer means the same thing everywhere.** It maps to
`reasoning_effort` on models that take one and is dropped on models that do
not. A model that does not accept the parameter rejects the entire request, so
it is sent only against an allowlist of known reasoning models, overridable
with `OPENAI_REASONING`.

**Prompt-cache economics change.** The Anthropic path had explicit breakpoints
and reported cache writes; OpenAI caches implicitly and reports only reads, so
`cacheWriteTokens` is always zero there. Cost comparisons across providers
should not be made from that field.

## Alternatives rejected

**A neutral message format with no `raw`.** Would have meant either dropping
Anthropic's thinking blocks (the API rejects the conversation) or teaching the
port about them (which is the abstraction leaking anyway). An opaque field the
loop never inspects is smaller and more honest.

**Deleting the Anthropic adapter outright.** It is ~150 lines behind the port
and it is the only implementation with a proven track record against this
loop. Deleting it buys nothing and costs the ability to A/B a suspected
regression.

**A separate Groq adapter.** It speaks Chat Completions. Writing a second
implementation of the same protocol would guarantee the two drift.
