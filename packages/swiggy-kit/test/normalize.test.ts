import { describe, expect, it } from 'vitest';
import { loadFixture, loadFixtures } from '@bawarchi/swiggy-conformance';
import { normalize, normalizeThrown } from '../src/normalize.js';

/**
 * The normalizer is tested against **real production responses**, recorded and
 * sanitized by `@bawarchi/swiggy-conformance`. Not against our mock — that
 * would make the kit's correctness inherit every guess the mock makes.
 */

describe('normalize — against every recorded production response', () => {
  it('produces a usable result for all of them', async () => {
    const fixtures = await loadFixtures();
    expect(fixtures.length).toBeGreaterThanOrEqual(15);

    for (const fixture of fixtures) {
      const result = normalize(fixture.result);
      const label = `${fixture.domain}/${fixture.name ?? fixture.tool}`;

      if (fixture.isErrorCase === true) {
        expect(result.ok, `${label} should be a failure`).toBe(false);
      } else {
        expect(result.ok, `${label} should succeed`).toBe(true);
        if (result.ok) expect(result.data, `${label} payload`).toBeDefined();
      }
    }
  });

  it('picks the source matching the mode each response actually used', async () => {
    for (const fixture of await loadFixtures()) {
      if (fixture.isErrorCase === true) continue;
      const result = normalize(fixture.result);
      // Instamart ships the envelope in the text block AND a structured
      // payload; `normalize` prefers structuredContent, which is both the
      // cleaner payload and the one production keeps unwrapped.
      const expected =
        fixture.result.structuredContent !== undefined ? 'structuredContent' : 'jsonEnvelope';
      expect(result.source, `${fixture.domain}/${fixture.tool}`).toBe(expected);
    }
  });

  it('never leaks the envelope wrapper into data', async () => {
    // The classic mistake: handing `{success, data}` back as if it were the
    // payload. Nothing downstream should ever see a `success` key.
    for (const fixture of await loadFixtures()) {
      const result = normalize(fixture.result);
      if (result.ok) expect(result.data).not.toHaveProperty('success');
    }
  });
});

describe('normalize — the structured mode (most tools)', () => {
  it('unwraps structuredContent without an envelope around it', async () => {
    const fixture = await loadFixture('food', 'get_addresses');
    const result = normalize<{ addresses: unknown[]; pagination: unknown }>(fixture.result);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toBe('structuredContent');
    expect(Array.isArray(result.data.addresses)).toBe(true);
    expect(result.data.pagination).toBeDefined();
    // The prose is preserved as the message, not discarded.
    expect(result.message).toContain('saved addresses');
  });

  it('does not attempt to JSON.parse the prose block', async () => {
    // The bug that started all of this: JSON.parse("Found 2 saved addresses…").
    const fixture = await loadFixture('food', 'search_restaurants');
    const text = (fixture.result.content?.[0] as { text: string }).text;
    expect(() => JSON.parse(text) as unknown).toThrow();

    const result = normalize<{ restaurants: unknown[] }>(fixture.result);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.restaurants.length).toBeGreaterThan(0);
  });

  it('preserves the field types that surprised us', async () => {
    const fixture = await loadFixture('food', 'search_restaurants');
    const result = normalize<{ restaurants: Array<Record<string, unknown>> }>(fixture.result);
    if (!result.ok) throw new Error('expected success');

    const restaurant = result.data.restaurants[0] ?? {};
    // A normalizer that "helpfully" coerced these would hide real behaviour.
    expect(typeof restaurant['totalRatings']).toBe('string');
    expect(typeof restaurant['costForTwo']).toBe('string');
    expect(typeof restaurant['avgRating']).toBe('number');
  });
});

describe('normalize — Instamart sends both shapes at once', () => {
  it('prefers structuredContent when the envelope is also in the text block', async () => {
    // Re-measured 2026-08-16. Instamart did not move from envelope to
    // structured — it started sending BOTH: the envelope pretty-printed in the
    // text block, and the unwrapped payload in structuredContent. The two
    // carry different shapes, and structuredContent is the one already
    // unwrapped, so that is the one to read.
    const fixture = await loadFixture('instamart', 'search_products');
    expect(fixture.result.structuredContent).toBeDefined();

    const text = (fixture.result.content?.[0] as { text: string }).text;
    const inText = JSON.parse(text) as Record<string, unknown>;
    expect(inText).toHaveProperty('success');

    const result = normalize<{ products: unknown[]; nextOffset: string }>(fixture.result);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toBe('structuredContent');
    expect(Array.isArray(result.data.products)).toBe(true);
    // Either way the caller gets the payload, never the wrapper.
    expect(result.data).not.toHaveProperty('success');
  });

  it('reads both servers through one reader, despite different wire shapes', async () => {
    // Food puts prose in the text block; Instamart puts the envelope there.
    // Neither call site needs to know which.
    const food = normalize(await loadFixture('food', 'get_addresses').then((f) => f.result));
    const instamart = normalize(
      await loadFixture('instamart', 'get_addresses').then((f) => f.result),
    );

    expect(food.source).toBe('structuredContent');
    expect(instamart.source).toBe('structuredContent');
    expect(food.ok && instamart.ok).toBe(true);
  });
});

describe('normalize — failures, as production actually reports them', () => {
  it('detects the failure despite structuredContent being present', async () => {
    const fixture = await loadFixture('food', 'search_restaurants__bad_address');
    // This is the trap: production sets isError AND sends `structuredContent: {}`.
    expect(fixture.result.isError).toBe(true);
    expect(fixture.result.structuredContent).toEqual({});

    const result = normalize(fixture.result);
    expect(result.ok).toBe(false);
  });

  it('strips the Report ID and boilerplate out of the message', async () => {
    const fixture = await loadFixture('food', 'search_restaurants__bad_address');
    const result = normalize(fixture.result);
    if (result.ok) throw new Error('expected failure');

    // The caller gets the one useful line…
    expect(result.error.message).toMatch(/not found/i);
    expect(result.error.message).not.toContain('Report ID');
    expect(result.error.message).not.toContain('Something went wrong');
    // …and the diagnostic id separately, for support tickets.
    expect(result.error.reportId).toMatch(/^ERR-/);
  });

  it('classifies a bad address rather than falling through to UNKNOWN', async () => {
    for (const name of ['search_restaurants__bad_address', 'get_food_cart__bad_address']) {
      const fixture = await loadFixture('food', name);
      const result = normalize(fixture.result);
      if (result.ok) throw new Error('expected failure');
      expect(result.error.code, name).toBe('ADDRESS_NOT_FOUND');
      expect(result.error.retriable, name).toBe(false);
    }
  });

  it('sees through a NON-EMPTY structuredContent on an Instamart failure', async () => {
    // The sharpest version of the trap. On Food a failure carries
    // `structuredContent: {}` — empty, so "present ⇒ success" merely fails on
    // a technicality. On Instamart the failure carries the whole failure
    // envelope in structuredContent: present, non-empty, and containing
    // `success: false`. A reader keying on presence is confidently wrong.
    const fixture = await loadFixture('instamart', 'search_products__bad_address');
    expect(fixture.result.isError).toBe(true);
    expect(fixture.result.structuredContent).toBeDefined();
    expect(Object.keys(fixture.result.structuredContent ?? {}).length).toBeGreaterThan(0);
    expect(fixture.result.structuredContent).toHaveProperty('success', false);

    const result = normalize(fixture.result);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ADDRESS_NOT_FOUND');
    expect(result.error.reportId).toMatch(/^ERR-/);
  });
});

describe('normalize — empty payloads', () => {
  it('treats an empty coupons object as success, not failure', async () => {
    // `fetch_food_coupons` genuinely returns `{}` when there are none. Reading
    // that as a failure would send a caller down an error path over nothing.
    const fixture = await loadFixture('food', 'fetch_food_coupons');
    const result = normalize(fixture.result);
    expect(result.ok).toBe(true);
  });

  it('keeps the Food cart upstream leak intact rather than filtering it', async () => {
    const fixture = await loadFixture('food', 'get_food_cart');
    const result = normalize<Record<string, unknown>>(fixture.result);
    if (!result.ok) throw new Error('expected success');
    // We do not hide Swiggy's internal fields — a caller debugging against
    // production needs to see what production sent.
    expect(result.data).toHaveProperty('statusCode');
    expect(result.data).toHaveProperty('tid');
  });
});

describe('normalizeThrown — transport failures', () => {
  it('maps JSON-RPC -32001 to an auth failure', () => {
    const result = normalizeThrown(
      new Error('MCP error -32001: Cannot resolve session. Please authenticate again.'),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('UNAUTHENTICATED');
    expect(result.error.httpStatus).toBe(401);
    // Never retry with the same token.
    expect(result.error.retriable).toBe(false);
    expect(result.error.message).not.toContain('MCP error');
  });

  it('treats a 429 as retriable regardless of the body', () => {
    const result = normalizeThrown(new Error('Too many requests'), 429);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('RATE_LIMITED');
    expect(result.error.retriable).toBe(true);
  });

  it('marks 5xx retriable and 4xx not', () => {
    expect((normalizeThrown(new Error('boom'), 503) as { error: { retriable: boolean } }).error.retriable).toBe(true);
    expect((normalizeThrown(new Error('boom'), 404) as { error: { retriable: boolean } }).error.retriable).toBe(false);
  });

  it('defaults an unrecognised failure to NOT retriable', () => {
    // Retrying something we do not understand is how a client double-orders.
    const result = normalizeThrown(new Error('something entirely novel happened'));
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNKNOWN');
    expect(result.error.retriable).toBe(false);
  });
});
