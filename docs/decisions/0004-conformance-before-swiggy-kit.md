# ADR 0004 — Validate the mock against production before building on it

**Status**: Accepted · **Date**: 2026-08-09

## Context

ADR 0002 committed to a mock-first architecture and named its bounded risk:
"fidelity is only as good as the docs." Two things then sharpened that risk.

First, the docs contradict *themselves* in at least four places (ADR 0001):
`paymentMethod` `"Cash"` vs `"COD"`, `cartItems` vs `items`, `selectedAddressId`
required vs omitted, `variations` vs `variants`. If the reference pages are that
loose, the shapes may be loose too.

Second, the original premise for mock-first was overstated. `mcp.swiggy.com` is
**live and self-serve today**: Dynamic Client Registration plus phone-OTP OAuth
gets a working production token in minutes, with no application. Verified:

```
GET  /.well-known/oauth-authorization-server → 200, real metadata, DCR present
POST /food  (unauthenticated)                → 401, as documented
mcp-staging.swiggy.com                       → does not resolve (gated)
```

So "no credentials exist" was wrong. Credentials for *production* are reachable
now; only the seeded staging environment is gated behind the application.

Meanwhile `swiggy-kit` and `bawarchi-core` are both specified to be tested
*entirely* against the mock. Building them first would mean writing a normalizer,
an error classifier, and an idempotency guard against shapes nobody has ever
observed — and discovering the drift at staging, after three packages depend on it.

## Decision

Insert a read-only conformance harness before `swiggy-kit`, as a private
workspace package `@bawarchi/swiggy-conformance`.

It authenticates against production, calls only documented read-only tools, and
diffs live response *shapes* against the mock's, reporting divergence by severity.

Design constraints:

1. **Read-only is structural, not procedural.** An allowlist of read-only tools
   plus an independently-checked denylist of mutating ones, both consulted by a
   single `assertReadOnly()` that every live call passes through. A mis-edit of
   the allowlist cannot open a write path — there is a test that sabotages the
   allowlist and asserts the write is still blocked. The reason for the paranoia:
   a mutating call here spends real money and delivers real food.

2. **Compare shapes, never values.** Live returns different restaurants than our
   seed data, so value comparison is pure noise. Discarding values at extraction
   time also makes PII leakage impossible by construction rather than by a
   redaction pass — the user's real address cannot reach a report. The single
   exception is `error.message`, captured verbatim because the classifier is
   built on that text and it carries no user data.

3. **Direction of divergence carries different weight.** A field the mock invents
   (`FICTIONAL_IN_MOCK`) is high severity, because downstream code may come to
   depend on something that does not exist. A field production returns that the
   mock omits is medium — we are merely ignoring data.

4. **An inconclusive run must not exit 0.** With a stale token every probe fails,
   the difference count is legitimately zero, and a naive report reads as a clean
   bill of health. Exit code 3 and an explicit `INCONCLUSIVE` verdict prevent
   "nothing ran" from passing for "nothing wrong".

## Alternatives rejected

- **Build `swiggy-kit` first, validate later.** Cheapest now, most expensive
  later: every correction would ripple through a normalizer, a classifier, and
  their tests.
- **Wait for staging.** Staging needs an application, which wants a video of a
  working integration. The harness does not have to wait for that, and its output
  makes the eventual application stronger.
- **Read-write conformance against production.** Would validate the cart and order
  paths too, but at the cost of real orders and real money. Not defensible.
- **Read-write against staging, later.** Genuinely valuable — staging is seeded
  and places no real orders. Deferred until access exists; the probe structure is
  built to extend that way.

## Consequences

- One manual step: OAuth is interactive, so `login` needs a human once per 5 days.
  Acceptable for a tool run occasionally, and it also makes the missing-refresh-token
  constraint concrete rather than theoretical.
- The harness cannot verify the cart, order, or payment paths — precisely where the
  mock's most intricate behaviour lives. Those stay docs-only until staging access.
  This is the residual risk, and it is narrower than before.
- The findings are useful to Swiggy, not just to us. Two are already logged: the
  RFC 9728 metadata endpoint returns HTML, and the invalid-token message leaks
  internal detail (`Incorrect alg in MCP JWT`).
- A fourth workspace package deviates from the three named in the brief. It is
  tooling, kept `private: true`, and never shipped as part of the product.
