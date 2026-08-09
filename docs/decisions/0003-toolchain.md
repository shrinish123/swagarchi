# ADR 0003 — Toolchain: local Node 22, pnpm workspaces, strict TS

**Status**: Accepted · **Date**: 2026-08-09

## Context

The dev machine had Node 18.20.8 (snap) and no pnpm. Global `npm i -g` failed on
`/usr/local/lib` permissions. Node 18 is past EOL, and `@kapso/cli` — needed in
Phase 1 for the WhatsApp layer — requires Node ≥ 20.19.

## Decision

Install Node 22.17.1 into `~/.local/opt/node-v22.17.1-linux-x64` and activate
pnpm 9.15.4 via corepack from that install. `~/.bashrc` prepends it to `PATH`.
Nothing is installed system-wide and nothing needs root.

`engines.node` is pinned to `>=20.19` at the root and in each package so a
machine on an older Node fails at install rather than at some confusing runtime
error.

TypeScript is strict plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
`verbatimModuleSyntax`, and `isolatedModules`.

## Consequences

- `exactOptionalPropertyTypes` conflicts with the MCP SDK's transport typings:
  the concrete transport classes declare `onclose` / `sessionId` as
  `T | undefined` while the `Transport` interface declares them as optional
  properties. These are incompatible under the flag. Rather than relax it
  repo-wide for one upstream typing gap, the assertion is narrowed to the two
  `connect()` call sites and commented. Revisit when the SDK fixes it.
- `noUncheckedIndexedAccess` makes seed-data lookups verbose. Worth it: the
  mock indexes into records constantly and a silent `undefined` there would
  produce a wrong fixture rather than a loud failure.
- A future contributor on a different machine gets a working setup from
  `corepack enable && pnpm install`; the local Node install is a workaround for
  this box, not a project requirement.
