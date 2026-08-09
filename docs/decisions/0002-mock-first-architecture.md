# ADR 0002 — Build the mock before the client, and make it the test substrate

**Status**: Accepted · **Date**: 2026-08-09

## Context

No Swiggy MCP credentials exist yet — production access requires an application
and a demo video. Meanwhile every other package depends on knowing how the
platform behaves, especially how it *fails*.

## Decision

`swiggy-mcp-mock` ships first and is the only test substrate for `swiggy-kit`
and `bawarchi-core`. Design constraints that follow:

1. **Deterministic by default.** A seeded PRNG (`mulberry32`), a manual clock at
   a fixed epoch, and deep-cloned seed data per instance. `Math.random()` and
   `Date.now()` are banned from the domain layer. Cart-TTL and payment-timing
   tests advance a clock rather than sleeping, so the suite runs in ~1s.

2. **Faithful, not convenient.** The envelope ships in a **text** content block
   by default, because that is what real MCP servers do. `structuredContent` is
   opt-in (`envelopeDelivery: 'both'`). Defaulting to structured output would
   let a client skip text parsing entirely and then break against the live
   server — the exact class of bug this package exists to prevent.

3. **Transport faults at the transport layer.** A 429/401/5xx is not a tool
   result; it's an HTTP status a client branches on *before* parsing anything.
   Fault handlers therefore throw typed errors (`RateLimitError`,
   `UpstreamError`) that the HTTP host maps to real status codes and headers.
   In-process (in-memory transport) they surface as `isError` results, which is
   the SDK's faithful representation of the same failure.

4. **The 5xx-but-placed trap is modelled as a two-phase fault.** The handler runs
   to completion — the order genuinely lands in the world — and *then* the
   response fails. Any other implementation would make the trap untestable,
   because the whole point is that the side effect and the response disagree.

## Alternatives rejected

- **`nock`/HTTP-level fixtures.** Records shapes but not state machines. Cart
  TTL, stock depletion, and payment settlement are stateful; a fixture can't
  express "in stock at search, gone at cart".
- **Hand-rolled stubs per test.** Every test would re-encode its own idea of the
  envelope, so the deviations would drift apart instead of being pinned once.
- **Waiting for real credentials.** Would block all three packages, and the real
  server can't be asked to return a 503-after-commit on demand anyway.

## Consequences

- Fidelity is only as good as the docs. The vendored copy in `docs/vendor/`
  makes the mock's assumptions auditable and diffable when the docs move.
- Anything the docs describe only in prose (exact `similarProducts` grouping,
  real coupon stacking) is approximated. Those approximations are commented at
  the point of implementation.
- First contact with the live server will surface gaps. That contact is a
  planned task, not a surprise: run the same journey suite against real
  credentials and fold every difference back into the mock.
