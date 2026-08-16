import type { ConformanceReport, ProbeOutcome } from './runner.js';
import type { Finding } from './shape.js';

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

const KIND_EXPLANATION: Record<Finding['kind'], string> = {
  UNCONFIRMED_IN_LIVE:
    'the mock produces it and no live sample did — check before deleting; it may just be conditional',
  TYPE_MISMATCH: 'same field, different type — parsing will break',
  MISSING_IN_MOCK: 'production returns a field the mock omits — we may be ignoring useful data',
  OPTIONALITY_MISMATCH: 'field presence differs; may just reflect different catalogue data',
};

export function renderReport(report: ConformanceReport): string {
  const lines: string[] = [];
  const w = (s = ''): void => {
    lines.push(s);
  };

  w();
  w(c.bold('  Swiggy MCP conformance report'));
  w(c.dim(`  ${report.ranAt} · scope "${report.tokenScope}"`));
  w();

  // ─── tool inventory ───
  w(c.bold('  Tool inventory'));
  for (const diff of report.toolListDiff) {
    w(`    ${diff.domain}: ${diff.shared} shared`);
    if (diff.liveOnly.length > 0) {
      w(`      ${c.yellow('live only')} (mock missing): ${diff.liveOnly.join(', ')}`);
    }
    if (diff.mockOnly.length > 0) {
      w(`      ${c.red('mock only')} (does not exist live): ${diff.mockOnly.join(', ')}`);
    }
    if (diff.liveOnly.length === 0 && diff.mockOnly.length === 0) {
      w(`      ${c.green('exact match')}`);
    }
  }
  w();

  // ─── per-probe ───
  const compared = report.outcomes.filter((o) => o.status === 'compared');
  const problems = report.outcomes.filter((o) => o.status !== 'compared');

  w(c.bold('  Envelope conformance'));
  if (compared.length === 0) {
    w(c.dim('    nothing compared'));
  }
  for (const outcome of compared) {
    const high = outcome.findings.filter((f) => f.severity === 'high');
    const mark = high.length > 0 ? c.red('✗') : outcome.findings.length > 0 ? c.yellow('~') : c.green('✓');
    w(`    ${mark} ${c.bold(outcome.probe)}`);

    if (outcome.liveSuccess !== outcome.mockSuccess && outcome.mockSuccess !== undefined) {
      w(
        `        ${c.red('envelope success differs')}: live=${String(outcome.liveSuccess)} ` +
          `mock=${String(outcome.mockSuccess)}`,
      );
    }
    if (outcome.liveErrorMessage !== undefined) {
      w(`        live error text: ${c.cyan(`"${outcome.liveErrorMessage}"`)}`);
      if (outcome.mockErrorMessage !== undefined && outcome.mockErrorMessage !== outcome.liveErrorMessage) {
        w(`        mock error text: ${c.dim(`"${outcome.mockErrorMessage}"`)}`);
      }
    }
    for (const finding of outcome.findings) {
      if (finding.severity === 'info') continue;
      const colour = finding.severity === 'high' ? c.red : finding.severity === 'medium' ? c.yellow : c.dim;
      w(
        `        ${colour(finding.kind)} ${finding.path}` +
          `  ${c.dim(`live=${finding.live ?? '∅'} mock=${finding.mock ?? '∅'}`)}`,
      );
    }
  }

  if (problems.length > 0) {
    w();
    w(c.bold('  Not compared'));
    for (const outcome of problems) {
      const note =
        outcome.status === 'live-empty'
          ? c.dim('live returned an empty payload — shape unverifiable, mock left alone')
          : (outcome.detail ?? '');
      w(`    ${c.yellow('⊘')} ${outcome.probe} — ${outcome.status}: ${note}`);
    }
  }

  // ─── summary ───
  const everything = compared.flatMap((o) => o.findings);
  // `info` findings are observations, not differences. Counting them among the
  // differences is what made a clean mock look like a drifting one.
  const all = everything.filter((f) => f.severity !== 'info');
  const unconfirmed = everything.filter((f) => f.severity === 'info');
  const bySeverity = {
    high: all.filter((f) => f.severity === 'high').length,
    medium: all.filter((f) => f.severity === 'medium').length,
    low: all.filter((f) => f.severity === 'low').length,
  };

  w();
  w(c.bold('  Summary'));
  w(`    probes compared:  ${compared.length}/${report.outcomes.length}`);
  w(
    `    differences:      ${c.red(`${bySeverity.high} high`)}, ` +
      `${c.yellow(`${bySeverity.medium} medium`)}, ${c.dim(`${bySeverity.low} low`)}`,
  );

  if (unconfirmed.length > 0) {
    w();
    w(c.bold(`  Not seen live (${unconfirmed.length})`));
    w(
      c.dim(
        '    The mock produces these and no live sample did. That is not evidence\n' +
          '    the mock is wrong — a field can be conditional on the query, the\n' +
          '    account, the catalogue, or which variant of the tool ran. Check\n' +
          '    against production before deleting any of them.',
      ),
    );
    for (const finding of unconfirmed) w(`    ${c.dim('·')} ${finding.path}`);
  }

  const kinds = new Set(all.map((f) => f.kind));
  if (kinds.size > 0) {
    w();
    w(c.bold('  What these mean'));
    for (const kind of kinds) {
      w(`    ${kind}`);
      w(`      ${c.dim(KIND_EXPLANATION[kind])}`);
    }
  }

  w();
  if (compared.length === 0) {
    // Never let "0 differences" read as success when nothing was actually checked.
    w(`  ${c.red('INCONCLUSIVE — no probe completed, so nothing was verified.')}`);
    const allTransport = report.outcomes.every((o) => o.status === 'transport-error');
    if (allTransport) {
      w(c.dim('  Every probe failed at the transport layer. Usually a stale or invalid token:'));
      w(c.dim('    pnpm conformance:login'));
    }
  } else if (bySeverity.high > 0) {
    w(`  ${c.red('Fix the high-severity rows in the mock before building on it.')}`);
  } else {
    w(`  ${c.green('No high-severity divergence.')} The mock is a fair stand-in for these tools.`);
  }
  w();

  return lines.join('\n');
}

/** Machine-readable form. Contains shapes and error text only — never values. */
export function serializeReport(report: ConformanceReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function countHighSeverity(report: ConformanceReport): number {
  return report.outcomes
    .flatMap((o: ProbeOutcome) => o.findings)
    .filter((f) => f.severity === 'high').length;
}

/**
 * True when no probe completed. A run that verified nothing must not exit 0 —
 * otherwise a stale token silently reads as a clean bill of health in CI.
 */
export function isInconclusive(report: ConformanceReport): boolean {
  return !report.outcomes.some((o) => o.status === 'compared');
}
