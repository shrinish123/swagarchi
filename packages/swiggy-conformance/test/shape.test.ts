import { describe, expect, it } from 'vitest';
import { describeShape, diffShapes, shapeOf } from '../src/shape.js';

describe('shape extraction', () => {
  it('records types and keys but never values', () => {
    const shape = shapeOf({
      id: 'addr_01HXYZHOME',
      address: '221, Sobha Dewflower, Koramangala',
      lat: 12.9352,
    });
    // The whole point: a real home address cannot survive into a report.
    const serialized = JSON.stringify(shape);
    expect(serialized).not.toContain('Koramangala');
    expect(serialized).not.toContain('12.9352');
    expect(serialized).toContain('address');
    expect(describeShape(shape)).toBe('object{address,id,lat}');
  });

  it('marks a key optional when array elements disagree', () => {
    const shape = shapeOf([{ a: 1, b: 2 }, { a: 1 }]);
    if (shape.kind !== 'array' || shape.of?.kind !== 'object') throw new Error('bad shape');
    expect(shape.of.fields['a']?.always).toBe(true);
    expect(shape.of.fields['b']?.always).toBe(false);
  });

  it('handles empty arrays without inventing an element type', () => {
    const shape = shapeOf([]);
    if (shape.kind !== 'array') throw new Error('bad shape');
    expect(shape.of).toBeUndefined();
    expect(describeShape(shape)).toBe('array(empty)');
  });
});

describe('diffing', () => {
  it('treats a field the mock invents as medium — absence is not provable from one sample', () => {
    // Deliberately NOT high. A single live response proves a field exists; it
    // cannot prove one does not, because the field may be conditional on the
    // query, the account, or which variant of the tool ran. Three findings of
    // exactly this kind were false alarms on 2026-08-16. See `SEVERITY`.
    const findings = diffShapes(
      shapeOf({ a: 1 }),
      shapeOf({ a: 1, invented: 'x' }),
    );
    const invented = findings.find((f) => f.path.includes('invented'));
    expect(invented?.kind).toBe('FICTIONAL_IN_MOCK');
    expect(invented?.severity).toBe('medium');
  });

  it('flags a field production returns but the mock omits as medium', () => {
    const findings = diffShapes(shapeOf({ a: 1, extra: true }), shapeOf({ a: 1 }));
    expect(findings[0]?.kind).toBe('MISSING_IN_MOCK');
    expect(findings[0]?.severity).toBe('medium');
  });

  it('flags a type mismatch as high', () => {
    const findings = diffShapes(shapeOf({ nextOffset: '0' }), shapeOf({ nextOffset: 0 }));
    expect(findings[0]?.kind).toBe('TYPE_MISMATCH');
    expect(findings[0]?.live).toBe('string');
    expect(findings[0]?.mock).toBe('number');
  });

  it('reports nothing when shapes agree, whatever the values', () => {
    const live = shapeOf({ restaurants: [{ id: 'rest_9', rating: 4.9 }] });
    const mock = shapeOf({ restaurants: [{ id: 'rest_42', rating: 4.4 }] });
    // Different catalogues must not read as a contract difference.
    expect(diffShapes(live, mock)).toHaveLength(0);
  });

  it('recurses into nested objects and arrays', () => {
    const findings = diffShapes(
      shapeOf({ items: [{ variations: [{ id: 'v', price: 1 }] }] }),
      shapeOf({ items: [{ variations: [{ id: 'v', price: '1' }] }] }),
    );
    expect(findings[0]?.path).toBe('$.items[].variations[].price');
    expect(findings[0]?.kind).toBe('TYPE_MISMATCH');
  });

  it('treats a null on either side as a value accident, not a contract break', () => {
    // `restaurantName: null` is common in real responses; it should not be
    // reported as a type mismatch against a string.
    expect(diffShapes(shapeOf({ name: null }), shapeOf({ name: 'x' }))).toHaveLength(0);
    expect(diffShapes(shapeOf({ name: 'x' }), shapeOf({ name: null }))).toHaveLength(0);
  });

  it('does not compare element shapes when either array is empty', () => {
    // An empty live list tells us nothing; reporting it would be noise.
    expect(diffShapes(shapeOf({ orders: [] }), shapeOf({ orders: [{ id: 'x' }] }))).toHaveLength(0);
  });

  it('notes optionality differences at low severity', () => {
    const live = shapeOf([{ a: 1 }, { a: 1 }]);
    const mock = shapeOf([{ a: 1 }, {}]);
    const findings = diffShapes(live, mock);
    expect(findings.some((f) => f.kind === 'OPTIONALITY_MISMATCH' && f.severity === 'low')).toBe(
      true,
    );
  });
});
