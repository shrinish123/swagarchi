import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { loadFixture, loadFixtures } from '../src/record.js';

/**
 * Two jobs.
 *
 * 1. **Guard the repo.** These files are committed. If a future recording leaks
 *    something, this suite fails before the commit does damage.
 * 2. **Prove they are a usable spec.** The three-step reader below is the
 *    prototype of `swiggy-kit`'s normalizer, exercised against real production
 *    output rather than against our mock. That is the whole point of recording:
 *    the kit's correctness stops depending on anything we guessed.
 */

/** Values that must never appear. Kept generic — real tokens are not committed. */
const FORBIDDEN_PATTERNS = [
  // A 10-digit Indian mobile, or any longer unmasked run of digits in a phone field.
  /"phoneNumber"\s*:\s*"(?!\*)/,
  // Bearer tokens or anything token-shaped.
  /eyJ[A-Za-z0-9_-]{20,}/,
  /Bearer\s+[A-Za-z0-9._-]{20,}/,
];

/** Every fixture identity must use the synthetic scheme. */
const SYNTHETIC_ID = /^(addr_fixture_\d+|session_fixture_\d+|99\d{11})$/;

describe('recorded fixtures — repo safety', () => {
  it('has fixtures for both servers', async () => {
    const all = await loadFixtures();
    expect(all.length).toBeGreaterThanOrEqual(10);
    expect(all.some((f) => f.domain === 'food')).toBe(true);
    expect(all.some((f) => f.domain === 'instamart')).toBe(true);
  });

  it('contains no credentials or unmasked phone numbers', async () => {
    const serialized = JSON.stringify(await loadFixtures());
    for (const pattern of FORBIDDEN_PATTERNS) {
      expect(pattern.test(serialized), `matched ${String(pattern)}`).toBe(false);
    }
  });

  it('uses only synthetic identities for the account holder', async () => {
    const addresses = await loadFixture('food', 'get_addresses');
    const data = addresses.result.structuredContent as {
      addresses: Array<{ id: string; addressLine: string; phoneNumber: string }>;
    };
    for (const address of data.addresses) {
      expect(address.id).toMatch(SYNTHETIC_ID);
      expect(address.addressLine).toContain('Test User');
      expect(address.phoneNumber).toMatch(/^\*+\d*$/);
    }
  });

  it('scrubs the prose text as well as the payload, consistently', async () => {
    const fixture = await loadFixture('food', 'get_addresses');
    const text = (fixture.result.content?.[0] as { text: string }).text;
    const data = fixture.result.structuredContent as { addresses: Array<{ id: string }> };

    expect(text).toContain('Test User');
    // The id quoted in the prose must match the id in the payload — otherwise a
    // normalizer test that cross-references them would be testing a lie.
    expect(text).toContain(data.addresses[0]!.id);
  });
});

describe('recorded fixtures — faithful to production', () => {
  it('captures BOTH delivery modes, which is why they exist', async () => {
    const all = (await loadFixtures()).filter((f) => f.isErrorCase !== true);
    const modes = new Set(all.map((f) => f.delivery));
    // If a future Swiggy change collapsed these into one, the whole three-step
    // normalizer rule would need revisiting — so assert both are still real.
    // They have already moved once: on 2026-08-16 Instamart began sending the
    // envelope AND structuredContent together, having previously sent the
    // envelope alone.
    expect(modes.has('structured')).toBe(true);
    expect(modes.has('envelope')).toBe(true);
  });

  it('shows the two servers using different wire shapes for the same job', async () => {
    // Re-measured 2026-08-16: the split is per SERVER now, not per tool.
    // Instamart puts the envelope in the text block on every tool; Food puts
    // prose there. Both also send structuredContent.
    const instamart = (await loadFixtures('instamart')).filter((f) => f.isErrorCase !== true);
    for (const fixture of instamart) {
      expect(fixture.delivery, `instamart/${fixture.tool}`).toBe('envelope');
      expect(fixture.result.structuredContent, `instamart/${fixture.tool}`).toBeDefined();
    }

    const food = (await loadFixtures('food')).filter((f) => f.isErrorCase !== true);
    for (const fixture of food) {
      expect(fixture.delivery, `food/${fixture.tool}`).toBe('structured');
    }
  });

  it('preserves the field types that surprised us', async () => {
    const search = await loadFixture('food', 'search_restaurants');
    const data = search.result.structuredContent as {
      restaurants: Array<Record<string, unknown>>;
    };
    const first = data.restaurants[0] ?? {};
    // These are the exact traps the fixture exists to pin.
    expect(typeof first['totalRatings']).toBe('string');
    expect(typeof first['costForTwo']).toBe('string');
    expect(typeof first['avgRating']).toBe('number');
  });

  it('preserves the raw upstream leak on an empty Food cart', async () => {
    const cart = await loadFixture('food', 'get_food_cart');
    const data = cart.result.structuredContent as Record<string, unknown>;
    // Swiggy's internal HTTP fields, reproduced because clients will meet them.
    expect(data).toHaveProperty('statusCode');
    expect(data).toHaveProperty('tid');
    expect(data).toHaveProperty('deviceId');
  });
});

// ─── the normalizer prototype ───────────────────────────────────────────────

interface Reading {
  source: 'structuredContent' | 'jsonEnvelope' | 'prose';
  data: unknown;
  message: string;
}

/**
 * The three-step rule, in the shape `swiggy-kit` will implement it. Kept here
 * so the rule is proven against every recorded response before the kit exists.
 */
function read(result: CallToolResult): Reading {
  const first = result.content?.[0];
  const text = first && first.type === 'text' ? first.text : '';

  if (result.structuredContent !== undefined) {
    return { source: 'structuredContent', data: result.structuredContent, message: text };
  }
  try {
    const envelope = JSON.parse(text) as { success?: boolean; data?: unknown; message?: string };
    if (typeof envelope === 'object' && envelope !== null && 'success' in envelope) {
      return { source: 'jsonEnvelope', data: envelope.data, message: envelope.message ?? '' };
    }
  } catch {
    /* prose */
  }
  return { source: 'prose', data: undefined, message: text };
}

describe('the three-step reader, against real production output', () => {
  it('extracts a payload from every recorded response', async () => {
    const all = (await loadFixtures()).filter((f) => f.isErrorCase !== true);
    for (const fixture of all) {
      const reading = read(fixture.result);
      expect(reading.data, `${fixture.domain}/${fixture.tool} yielded no payload`).toBeDefined();
      expect(typeof reading.data).toBe('object');
    }
  });

  it('picks the source that matches the recorded delivery mode', async () => {
    for (const fixture of (await loadFixtures()).filter((f) => f.isErrorCase !== true)) {
      const reading = read(fixture.result);
      // `delivery` records what came down the wire; the reader's choice is a
      // different question, because a response can carry both shapes. Where it
      // does, structuredContent wins — it is the payload already unwrapped.
      const expected =
        fixture.result.structuredContent !== undefined ? 'structuredContent' : 'jsonEnvelope';
      expect(reading.source, `${fixture.domain}/${fixture.tool}`).toBe(expected);
    }
  });

  it('never returns the envelope wrapper as the payload', async () => {
    // The classic mistake: handing `{success, data}` to the caller as if it were
    // the data. Nothing downstream should ever see a `success` key.
    for (const fixture of (await loadFixtures()).filter((f) => f.isErrorCase !== true)) {
      const reading = read(fixture.result);
      expect(reading.data).not.toHaveProperty('success');
    }
  });

  it('always recovers a human-readable message', async () => {
    for (const fixture of (await loadFixtures()).filter((f) => f.isErrorCase !== true)) {
      const reading = read(fixture.result);
      expect(reading.message.length, `${fixture.domain}/${fixture.tool}`).toBeGreaterThan(0);
    }
  });

  it('would break if it skipped step 1 — the bug that started all this', async () => {
    const structured = (await loadFixtures()).filter(
      (f) => f.delivery === 'structured' && f.isErrorCase !== true,
    );
    expect(structured.length).toBeGreaterThan(0);
    for (const fixture of structured) {
      const text = (fixture.result.content?.[0] as { text: string }).text;
      // Proof the prose really is prose: a naive JSON.parse throws on all of it.
      expect(() => JSON.parse(text) as unknown).toThrow();
    }
  });
});
