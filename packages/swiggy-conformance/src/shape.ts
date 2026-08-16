/**
 * Structural signatures of JSON values, and diffs between them.
 *
 * Two properties matter here:
 *
 *  - **No PII, by construction.** A shape records types and key names, never
 *    values. The user's real home address cannot leak into a report or an
 *    artifact, because values are discarded at extraction time. (One deliberate
 *    exception, handled elsewhere: `error.message` strings are captured verbatim,
 *    because the error classifier is built on that text and the messages contain
 *    no user data.)
 *
 *  - **Catalogue-independent.** Live Swiggy returns different restaurants than
 *    our seed data. Comparing values would be pure noise; comparing shapes tells
 *    us whether the *contract* matches.
 */

export type Shape =
  | { kind: 'string' }
  | { kind: 'number' }
  | { kind: 'boolean' }
  | { kind: 'null' }
  | { kind: 'unknown' }
  | { kind: 'array'; of: Shape | undefined; length: number }
  | { kind: 'object'; fields: Record<string, Field> };

export interface Field {
  shape: Shape;
  /** False when the key was missing from at least one sibling in an array. */
  always: boolean;
}

export function shapeOf(value: unknown): Shape {
  if (value === null) return { kind: 'null' };
  switch (typeof value) {
    case 'string':
      return { kind: 'string' };
    case 'number':
      return { kind: 'number' };
    case 'boolean':
      return { kind: 'boolean' };
    default:
      break;
  }

  if (Array.isArray(value)) {
    const elementShapes = value.map(shapeOf);
    return {
      kind: 'array',
      of: elementShapes.length === 0 ? undefined : elementShapes.reduce(mergeShapes),
      length: value.length,
    };
  }

  if (typeof value === 'object') {
    const fields: Record<string, Field> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      fields[key] = { shape: shapeOf(child), always: true };
    }
    return { kind: 'object', fields };
  }

  return { kind: 'unknown' };
}

/**
 * Merge two shapes into one that describes both. Used across array elements so
 * a key present on only some elements is correctly marked optional — that
 * optionality is exactly the kind of thing a client gets wrong.
 */
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (a.kind === 'null') return b.kind === 'null' ? a : optionalize(b);
  if (b.kind === 'null') return optionalize(a);

  if (a.kind !== b.kind) return { kind: 'unknown' };

  if (a.kind === 'array' && b.kind === 'array') {
    const of =
      a.of === undefined ? b.of : b.of === undefined ? a.of : mergeShapes(a.of, b.of);
    return { kind: 'array', of, length: Math.max(a.length, b.length) };
  }

  if (a.kind === 'object' && b.kind === 'object') {
    const fields: Record<string, Field> = {};
    const keys = new Set([...Object.keys(a.fields), ...Object.keys(b.fields)]);
    for (const key of keys) {
      const left = a.fields[key];
      const right = b.fields[key];
      if (left && right) {
        fields[key] = {
          shape: mergeShapes(left.shape, right.shape),
          always: left.always && right.always,
        };
      } else {
        // Present on one side only → optional.
        fields[key] = { shape: (left ?? right)!.shape, always: false };
      }
    }
    return { kind: 'object', fields };
  }

  return a;
}

/** A nullable value is still that type, just not guaranteed present. */
function optionalize(shape: Shape): Shape {
  return shape;
}

export function describeShape(shape: Shape): string {
  switch (shape.kind) {
    case 'array':
      return shape.of === undefined ? 'array(empty)' : `array<${describeShape(shape.of)}>`;
    case 'object':
      return `object{${Object.keys(shape.fields).sort().join(',')}}`;
    default:
      return shape.kind;
  }
}

// ─── Diffing ────────────────────────────────────────────────────────────────

export type FindingKind =
  /** Live returned a field the mock never produces — the mock is incomplete. */
  | 'MISSING_IN_MOCK'
  /**
   * The mock produces a field that did NOT appear in any live sample.
   *
   * Named for what was observed, not for what it implies. It was once
   * `UNCONFIRMED_IN_LIVE`, which asserted the mock had invented the field — a
   * conclusion no number of samples can actually reach, because the field may
   * be conditional on the query, the account, the catalogue, or which variant
   * of the tool ran. That name cost real time on 2026-08-16 and nearly cost
   * three correctly-modelled behaviours: `subcategories` (real, on 2 of 20
   * live menu categories) and `similarProducts` (real, returns for "paneer"
   * and not for "milk") were both reported as fictional and both were true.
   *
   * Multi-sampling was tried as the fix and did not work: the samples repeat
   * the same query against the same restaurant, so they repeat rather than
   * vary, and the variation that would matter is across production's catalogue
   * — which is not ours to vary. `subcategories` stayed flagged through three
   * samples while being demonstrably real.
   *
   * So this is `info`. It is listed for someone investigating, and it is NOT
   * counted among the differences, because it is not evidence of one.
   */
  | 'UNCONFIRMED_IN_LIVE'
  /** Both produce the field, with different types. */
  | 'TYPE_MISMATCH'
  /** Optionality disagrees. */
  | 'OPTIONALITY_MISMATCH';

export interface Finding {
  kind: FindingKind;
  /** Dotted path, with `[]` for array elements. */
  path: string;
  live: string | undefined;
  mock: string | undefined;
  /**
   * UNCONFIRMED_IN_LIVE is the dangerous one: swiggy-kit could come to depend on
   * a field that does not exist in production.
   */
  severity: 'high' | 'medium' | 'low' | 'info';
}

/**
 * Severity tracks how much a SINGLE live sample can actually prove.
 *
 * One request proves **presence**, never **absence**. If live returned a field,
 * that field exists; if it did not, the field may simply be conditional — on
 * the query, the account, the catalogue, or which variant of the tool ran.
 *
 * `UNCONFIRMED_IN_LIVE` used to be `high`, which had it exactly backwards: it is
 * the one finding built entirely on absence. On 2026-08-16 it cried wolf three
 * times in a single session — `subcategories` (real, on 2 of 20 live menu
 * categories), `similarProducts` (real, appears for "paneer" and not for
 * "milk"), and five `search_menu` fields (the probe happened to hit the
 * scoped variant, which returns a different shape). Acting on it would have
 * deleted three correctly-modelled behaviours.
 *
 * So it is `medium`: worth investigating with more samples, never worth
 * failing a build on. `TYPE_MISMATCH` stays `high` because both sides had the
 * field and disagreed about its type — that is provable from one sample, and
 * it is the one that actually breaks parsing.
 */
const SEVERITY: Record<FindingKind, Finding['severity']> = {
  TYPE_MISMATCH: 'high',
  // Live returned it and we do not model it — presence, so strong evidence.
  MISSING_IN_MOCK: 'medium',
  // Absence, which no number of samples can prove. Reported separately from
  // the differences rather than counted among them — see the note on the kind.
  UNCONFIRMED_IN_LIVE: 'info',
  OPTIONALITY_MISMATCH: 'low',
};

function finding(
  kind: FindingKind,
  path: string,
  live: string | undefined,
  mock: string | undefined,
): Finding {
  return { kind, path, live, mock, severity: SEVERITY[kind] };
}

/**
 * Compare the live shape (source of truth) against the mock's.
 * `live` being undefined means the field does not exist in production.
 */
export function diffShapes(
  live: Shape | undefined,
  mock: Shape | undefined,
  path = '$',
): Finding[] {
  if (live === undefined && mock === undefined) return [];
  if (live === undefined) {
    return [finding('UNCONFIRMED_IN_LIVE', path, undefined, describeShape(mock!))];
  }
  if (mock === undefined) {
    return [finding('MISSING_IN_MOCK', path, describeShape(live), undefined)];
  }

  // An empty array on either side tells us nothing about element shape.
  if (live.kind === 'array' && mock.kind === 'array') {
    if (live.of === undefined || mock.of === undefined) return [];
    return diffShapes(live.of, mock.of, `${path}[]`);
  }

  if (live.kind !== mock.kind) {
    // `null` on one side is a value accident, not a contract difference.
    if (live.kind === 'null' || mock.kind === 'null') return [];
    return [finding('TYPE_MISMATCH', path, describeShape(live), describeShape(mock))];
  }

  if (live.kind === 'object' && mock.kind === 'object') {
    const out: Finding[] = [];
    const keys = new Set([...Object.keys(live.fields), ...Object.keys(mock.fields)]);
    for (const key of [...keys].sort()) {
      const liveField = live.fields[key];
      const mockField = mock.fields[key];
      const childPath = `${path}.${key}`;

      out.push(...diffShapes(liveField?.shape, mockField?.shape, childPath));

      if (liveField && mockField && liveField.always !== mockField.always) {
        out.push(
          finding(
            'OPTIONALITY_MISMATCH',
            childPath,
            liveField.always ? 'always' : 'optional',
            mockField.always ? 'always' : 'optional',
          ),
        );
      }
    }
    return out;
  }

  return [];
}
