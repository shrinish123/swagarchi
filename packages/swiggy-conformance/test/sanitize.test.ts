import { describe, expect, it } from 'vitest';
import {
  applyToString,
  buildSubstitutions,
  emptyFacts,
  harvestFacts,
  sanitize,
  scanForLeaks,
} from '../src/sanitize.js';

/**
 * These fixtures get committed to a public repo. If sanitization has a hole,
 * a real person's home address ends up on GitHub. Everything here is written
 * against that consequence.
 *
 * The sample payloads below mimic the *shape* of live responses using clearly
 * invented personal data.
 */

const LIVE_ADDRESSES = {
  addresses: [
    {
      id: 'd1l27cgfop9jb6or1hag',
      addressLine: 'Ravi Kumar: 25, G Block, Sector 56, Noida, Uttar Pradesh 201301, India',
      phoneNumber: '****2932',
      addressCategory: 'Other',
      addressTag: 'PG',
    },
    {
      id: '124478086',
      addressLine: 'Ravi Kumar: Sds 403, Boundary Rd, MMM Hall, Kharagpur, West Bengal 721302',
      phoneNumber: '****2932',
      addressCategory: 'Home',
      addressTag: 'home',
    },
  ],
  total: 2,
  pagination: { page: 1, pageSize: 10, total: 2, totalPages: 1, hasMore: false },
};

const LIVE_PROSE =
  'Found 2 saved addresses (page 1 of 1, showing 2):\n' +
  '1. [PG] Ravi Kumar: 25, G Block, Sector 56, Noida, Uttar Pradesh 201301, India ' +
  '(ID: d1l27cgfop9jb6or1hag)\n' +
  '2. [home] Ravi Kumar: Sds 403, Boundary Rd, MMM Hall, Kharagpur, West Bengal 721302 ' +
  '(ID: 124478086)';

function factsFrom(...payloads: unknown[]) {
  const facts = emptyFacts();
  for (const payload of payloads) harvestFacts(payload, facts);
  return facts;
}

describe('harvesting identifying values', () => {
  it('finds the account holder name from the addressLine prefix', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    expect(facts.userName).toBe('Ravi Kumar');
  });

  it('collects address ids, lines and phone numbers', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    expect(facts.addressIds).toEqual(['d1l27cgfop9jb6or1hag', '124478086']);
    expect(facts.addressLines).toHaveLength(2);
    // Deduplicated — the same phone appears on both addresses.
    expect(facts.phoneNumbers).toEqual(['****2932']);
  });

  it('treats restaurant names as identifying ONLY inside order history', () => {
    const searchResults = { restaurants: [{ id: '1', restaurantName: 'Meghana Foods' }] };
    const orderHistory = { orders: [{ orderId: '517103', restaurantName: "Askaan's Pizza" }] };
    const facts = factsFrom(searchResults, orderHistory);

    // Public catalogue data stays — it is the useful part of a fixture.
    expect(facts.orderedFrom).not.toContain('Meghana Foods');
    // What you ordered and from where is a habit signal.
    expect(facts.orderedFrom).toContain("Askaan's Pizza");
    expect(facts.orderIds).toContain('517103');
  });

  it("collects Swiggy's leaked internal session identifiers", () => {
    const facts = factsFrom({ tid: 'tid_abc', sid: 'sid_def', deviceId: 'dev_ghi' });
    expect(facts.sessionIds).toEqual(['tid_abc', 'sid_def', 'dev_ghi']);
  });
});

describe('substitution', () => {
  it('removes every identifying value from a structured payload', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    const clean = sanitize(LIVE_ADDRESSES, subs);
    const serialized = JSON.stringify(clean);

    expect(serialized).not.toContain('Ravi Kumar');
    expect(serialized).not.toContain('Noida');
    expect(serialized).not.toContain('Kharagpur');
    expect(serialized).not.toContain('d1l27cgfop9jb6or1hag');
    expect(serialized).not.toContain('2932');
  });

  it('preserves structure and types exactly', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    const clean = sanitize(LIVE_ADDRESSES, buildSubstitutions(facts));

    // The whole point of a fixture: same keys, same types, same nesting.
    expect(Object.keys(clean)).toEqual(Object.keys(LIVE_ADDRESSES));
    expect(clean.addresses).toHaveLength(2);
    expect(Object.keys(clean.addresses[0]!)).toEqual(Object.keys(LIVE_ADDRESSES.addresses[0]!));
    expect(typeof clean.total).toBe('number');
    expect(clean.pagination).toEqual(LIVE_ADDRESSES.pagination);
    // Non-identifying values survive untouched.
    expect(clean.addresses[0]!.addressTag).toBe('PG');
    expect(clean.addresses[1]!.addressCategory).toBe('Home');
  });

  it('scrubs prose text with the SAME map, keeping it consistent', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    const cleanProse = applyToString(LIVE_PROSE, subs);
    const cleanData = sanitize(LIVE_ADDRESSES, subs);

    expect(cleanProse).not.toContain('Ravi Kumar');
    expect(cleanProse).not.toContain('d1l27cgfop9jb6or1hag');
    // Prose keeps its structure so it still reads like a real message.
    expect(cleanProse).toContain('Found 2 saved addresses');
    expect(cleanProse).toContain('[PG]');
    // And the id in the prose matches the id in the payload — a normalizer test
    // that cross-references the two must still work.
    expect(cleanProse).toContain(cleanData.addresses[0]!.id);
  });

  it('leaves public catalogue data completely alone', () => {
    const menu = {
      restaurants: [
        { id: '35284', name: 'Biryani By Kilo', costForTwo: '₹700 for two', avgRating: 4.3 },
      ],
    };
    const clean = sanitize(menu, buildSubstitutions(factsFrom(LIVE_ADDRESSES)));
    // Values like "₹700 for two" are exactly what a normalizer must parse.
    expect(clean).toEqual(menu);
  });
});

describe('leak scanning — the last line of defence', () => {
  it('passes a properly sanitized fixture', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    const clean = JSON.stringify(sanitize(LIVE_ADDRESSES, subs));
    expect(scanForLeaks(clean, facts, subs)).toEqual([]);
  });

  it('catches an identifier that escaped into an unmapped field', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    // Simulate the real risk: a field the substitution map never visited,
    // carrying the address anyway.
    const sneaky = JSON.stringify({
      ...sanitize(LIVE_ADDRESSES, subs),
      widgetPayload: { caption: 'Deliver to 25, G Block, Sector 56, Noida' },
    });

    const leaks = scanForLeaks(sneaky, facts, subs);
    expect(leaks.length).toBeGreaterThan(0);
    expect(leaks.some((l) => l.token === 'Noida' || l.token === 'Sector')).toBe(true);
    // The operator gets enough context to find it.
    expect(leaks[0]?.context).toContain('Deliver to');
  });

  it('catches the raw name surviving anywhere', () => {
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    const leaks = scanForLeaks('{"note":"prepared for Ravi Kumar"}', facts, subs);
    expect(leaks.some((l) => l.label === 'userName' || l.token === 'Kumar')).toBe(true);
  });

  it('does not flag our own synthetic placeholders', () => {
    // A false positive here would block every recording, so this matters.
    // It also guards a subtle trap: a placeholder must not CONTAIN a real token.
    // "Bengaluru" contains "Bengal" from a real "West Bengal" address, so using
    // plausible place names as placeholders makes substitution self-defeating.
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    for (const sub of subs) {
      for (const other of subs) {
        expect(
          sub.replace.toLowerCase().includes(other.find.toLowerCase()),
          `placeholder "${sub.replace}" must not contain real token "${other.find}"`,
        ).toBe(false);
      }
    }

    const clean = JSON.stringify({
      addressLine: 'Test User: 1 Fixture Street, Sampleton, Testcity 000001',
      id: 'addr_fixture_01',
    });
    expect(scanForLeaks(clean, facts, subs)).toEqual([]);
  });

  it('substitutes geography even inside public catalogue data', () => {
    // A fixture recorded from a real account returns nearby restaurants, which
    // discloses the user's city as surely as their address does.
    const facts = factsFrom(LIVE_ADDRESSES);
    const subs = buildSubstitutions(facts);
    const catalogue = { restaurants: [{ city: 'Noida 1', areaName: 'Sector 41' }] };
    const clean = JSON.stringify(sanitize(catalogue, subs));
    expect(clean).not.toContain('Noida');
    expect(clean).not.toContain('Sector');
    expect(scanForLeaks(clean, facts, subs)).toEqual([]);
  });

  it('ignores fragments too short to be identifying', () => {
    const facts = emptyFacts();
    facts.userName = 'Al';
    facts.addressLines = ['Al: 1 A Rd'];
    const subs = buildSubstitutions(facts);
    // Two-letter tokens would match everything; the scanner requires >= 4.
    expect(scanForLeaks('{"a":"normal text with Rd and A"}', facts, subs)).toEqual([]);
  });
});
