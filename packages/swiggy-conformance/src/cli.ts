#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  describeToken,
  isExpired,
  loadToken,
  login,
  tokenPath,
} from './oauth.js';
import { PROBES, assertProbesSafe } from './probes.js';
import { countHighSeverity, isInconclusive, renderReport, serializeReport } from './report.js';
import { recordFixtures } from './record.js';
import { runConformance } from './runner.js';
import { captureSchemas, diffSchemas } from './schemas.js';
import { FORBIDDEN_TOOLS, READ_ONLY_TOOLS, assertListsDisjoint } from './safety.js';

const log = (msg = ''): void => {
  process.stdout.write(`${msg}\n`);
};

const HELP = `swiggy-conformance — diff the mock against live Swiggy (read-only)

Usage (from the repo root):
  pnpm conformance:audit    Show exactly what WOULD be called. No network, no auth.
  pnpm conformance:login    Authenticate (phone + OTP). Once per 5 days.
  pnpm conformance:run      Run the comparison and write a report.
  pnpm conformance:record   Record sanitized fixtures from the live read path.
  pnpm conformance:schemas  Capture + diff tool INPUT schemas (covers write tools).

Options for run:
  --out <path>   Where to write the JSON report (default reports/conformance-<ts>.json)

Safety: this harness calls ONLY documented read-only tools, enforced by an
allowlist plus an independent denylist (src/safety.ts). It cannot place an
order, mutate a cart, apply a coupon, or move money.
`;

function cmdDryRun(): void {
  assertListsDisjoint();
  assertProbesSafe();

  log();
  log('  DRY RUN — no network calls, nothing authenticated.');
  log();
  log(`  Read-only allowlist (${READ_ONLY_TOOLS.size} tools):`);
  for (const tool of [...READ_ONLY_TOOLS].sort()) log(`    · ${tool}`);
  log();
  log(`  Explicitly forbidden (${FORBIDDEN_TOOLS.size} tools) — blocked even if allowlisted:`);
  for (const tool of [...FORBIDDEN_TOOLS].sort()) log(`    ✗ ${tool}`);
  log();
  log(`  Probes that would run, in order (${PROBES.length}):`);
  for (const [i, probe] of PROBES.entries()) {
    log(`    ${String(i + 1).padStart(2)}. ${probe.name}`);
    log(`        ${probe.rationale}`);
  }
  log();
  log('  Every live call passes through assertReadOnly(). No order can be placed.');
  log();
}

async function cmdLogin(): Promise<void> {
  const existing = await loadToken();
  if (existing && !isExpired(existing)) {
    log();
    log(`  Already authenticated — ${describeToken(existing)}.`);
    log(`  Token: ${tokenPath()}`);
    log('  Re-running login will replace it.');
    log();
  }

  log();
  log('  Swiggy uses OAuth 2.1 + PKCE. A browser will open for phone + OTP.');
  log('  This authenticates YOUR Swiggy account against production.');
  log();

  const { token, tokenEndpointEncoding } = await login(log);

  log();
  log(`  ✅ Authenticated — ${describeToken(token)}`);
  log(`  Token endpoint accepted a ${tokenEndpointEncoding.toUpperCase()} body.`);
  if (tokenEndpointEncoding === 'form') {
    log('  Note: the docs show a JSON body, but only form encoding worked — a doc bug worth reporting.');
  }
  log();
  log('  Next: pnpm conformance:run');
  log();
}

async function cmdRun(outPath: string | undefined): Promise<void> {
  const token = await loadToken();
  if (!token) {
    log();
    log('  No token found. Run the login command first:');
    log('    pnpm conformance:login');
    log();
    process.exitCode = 1;
    return;
  }
  if (isExpired(token)) {
    log();
    log(`  Token expired (${describeToken(token)}). Swiggy issues no refresh token in v1.0,`);
    log('  so re-run login to authenticate again:');
    log('    pnpm conformance:login');
    log();
    process.exitCode = 1;
    return;
  }

  log();
  log(`  Running read-only conformance against production — ${describeToken(token)}`);
  log('  No mutating tool can be called; see dry-run for the exact list.');

  const report = await runConformance(token, log);

  log(renderReport(report));

  const stamp = report.ranAt.replace(/[:.]/g, '-');
  const target = resolve(outPath ?? `reports/conformance-${stamp}.json`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, serializeReport(report));
  log(`  Full report: ${target}`);
  log('  It records shapes and error text only — no addresses, names, or order contents.');
  log();

  // Non-zero on high-severity divergence so this can gate CI later — and on an
  // inconclusive run, so "nothing ran" never passes for "nothing wrong".
  if (isInconclusive(report)) process.exitCode = 3;
  else if (countHighSeverity(report) > 0) process.exitCode = 2;
}

async function cmdRecord(): Promise<void> {
  const token = await loadToken();
  if (!token || isExpired(token)) {
    log();
    log('  No valid token. Run: pnpm conformance:login');
    log();
    process.exitCode = 1;
    return;
  }

  log();
  log('  Recording sanitized fixtures from live production (read-only).');
  log('  Real values are replaced with obvious placeholders, then the result is');
  log('  scanned for leaks. Nothing is written if anything survives.');

  const result = await recordFixtures(token, log);

  if (result.leaks.length > 0) {
    log();
    log(`  ✗ REFUSED TO WRITE — ${result.leaks.length} value(s) survived sanitization:`);
    for (const leak of result.leaks.slice(0, 10)) {
      log(`      [${leak.label}] "${leak.token}"`);
      log(`        …${leak.context.replace(/\s+/g, ' ')}…`);
    }
    log();
    log('  Add a rule to src/sanitize.ts for each, then re-run.');
    log();
    process.exitCode = 2;
    return;
  }

  log();
  log(`  ✅ ${result.written.length} fixture(s) written, 0 leaks detected.`);
  for (const path of result.written) log(`      ${path}`);
  if (result.skipped.length > 0) {
    log();
    log('  Skipped:');
    for (const s of result.skipped) log(`      ${s.probe} — ${s.reason}`);
  }
  log();
  log('  Review the diff before committing — these files go into the repo.');
  log();
}

async function cmdSchemas(): Promise<void> {
  const token = await loadToken();
  if (!token || isExpired(token)) {
    log('\n  No valid token. Run: pnpm conformance:login\n');
    process.exitCode = 1;
    return;
  }

  log();
  log('  Capturing live tool input schemas.');
  log('  tools/list is not a tool call — it mutates nothing, so this covers the');
  log('  INPUT side of write tools we can never invoke against production.');
  log();

  await captureSchemas(token, log);

  let high = 0;
  for (const domain of ['food', 'instamart'] as const) {
    const { findings } = await diffSchemas(domain, token);
    log('');
    log(`  ${domain}: ${findings.length} input divergence(s)`);
    for (const f of findings) {
      if (f.severity === 'high') high += 1;
      log(
        `    [${f.severity}] ${f.kind}  ${f.tool}${f.path.slice(1)}` +
          `  live=${f.live ?? '∅'} mock=${f.mock ?? '∅'}`,
      );
    }
    if (findings.length === 0) log('    ✓ inputs match exactly');
  }

  log();
  if (high > 0) {
    log(`  ✗ ${high} high-severity input divergence(s) — a caller built on the mock`);
    log('    would send arguments production rejects. Fix the mock.');
    process.exitCode = 2;
  } else {
    log('  ✓ No high-severity input divergence.');
  }
  log();
}

async function main(): Promise<void> {
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE') process.exit(0);
    throw err;
  });

  const argv = process.argv.slice(2);
  const command = argv[0];
  const outIndex = argv.indexOf('--out');
  const outPath = outIndex >= 0 ? argv[outIndex + 1] : undefined;

  switch (command) {
    case 'login':
      await cmdLogin();
      return;
    case 'dry-run':
      cmdDryRun();
      return;
    case 'run':
      await cmdRun(outPath);
      return;
    case 'record':
      await cmdRecord();
      return;
    case 'schemas':
      await cmdSchemas();
      return;
    default:
      process.stdout.write(HELP);
      if (command !== undefined && command !== '--help' && command !== '-h') {
        process.exitCode = 1;
      }
  }
}

void main().catch((err: unknown) => {
  process.stderr.write(`\n${err instanceof Error ? err.message : String(err)}\n\n`);
  process.exitCode = 1;
});
