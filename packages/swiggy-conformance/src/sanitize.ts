/**
 * Turning a live Swiggy response into a committable fixture.
 *
 * Shape extraction was safe by construction — it threw values away. Fixtures
 * cannot do that: a normalizer test needs real values, because the values are
 * where the surprises live (`totalRatings: "412.9k"`, `costForTwo: "₹700 for
 * two"`, `inStock: 1`). So sanitization here is deliberate, and verified.
 *
 * The approach is substitution, not deletion:
 *
 *   1. Build a map of every real identifying value → an obviously-synthetic
 *      replacement, derived from the account's own responses.
 *   2. Apply it to `structuredContent` **and** to the prose text blocks, so the
 *      two stay consistent with each other.
 *   3. Scan the finished fixture for any surviving real token and REFUSE to
 *      write if one is found.
 *
 * Replacements are deliberately, visibly fake ("Test User", "Placeholder
 * Address"). Realistic-looking substitutes would collide with the leak scanner
 * and blunt its signal — and the realism that matters for a normalizer is
 * structure and type, not whether an address sounds plausible.
 *
 * What is NOT redacted: public catalogue data — restaurant names, menu items,
 * prices, product listings. That is not personal, and it is the most valuable
 * part of the fixture.
 */

export interface Substitution {
  /** The real value to remove. */
  find: string;
  /** The synthetic value to put in its place. */
  replace: string;
  /** What kind of data this is — used in the recording summary. */
  label: string;
  /**
   * Match regardless of case.
   *
   * Set for place and name tokens, because the catalogue does not echo the
   * account's own casing: an address reading "Sector 122" turns up in
   * restaurant data as "SECTOR-122". The leak detector lowercases before it
   * compares, so a case-sensitive substituter produced a deadlock — the
   * detector could see the value the substituter had just failed to replace,
   * and the recorder refused to write anything at all.
   */
  caseInsensitive?: boolean;
}

/** Values pulled out of live responses that identify the account holder. */
export interface AccountFacts {
  /** Display name, e.g. from the "<Name>: <address>" prefix in addressLine. */
  userName?: string | undefined;
  addressIds: string[];
  addressLines: string[];
  phoneNumbers: string[];
  orderIds: string[];
  /** Restaurant names appearing in *order history* — reveals habits. */
  orderedFrom: string[];
  /** Item names from past orders. */
  orderedItems: string[];
  /** Internal session identifiers Swiggy leaks (tid / sid / deviceId). */
  sessionIds: string[];
}

export function emptyFacts(): AccountFacts {
  return {
    userName: undefined,
    addressIds: [],
    addressLines: [],
    phoneNumbers: [],
    orderIds: [],
    orderedFrom: [],
    orderedItems: [],
    sessionIds: [],
  };
}

// ─── harvesting the facts ───────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pushUnique(list: string[], value: unknown): void {
  if (typeof value === 'string' && value.length > 0 && !list.includes(value)) {
    list.push(value);
  }
}

/**
 * Walk any live payload and collect identifying values. Deliberately greedy —
 * over-collecting costs nothing, under-collecting leaks.
 */
export function harvestFacts(payload: unknown, facts: AccountFacts): AccountFacts {
  const visit = (node: unknown, keyPath: string[]): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, keyPath);
      return;
    }
    const record = asRecord(node);
    if (!record) return;

    const inAddresses = keyPath.includes('addresses');
    const inOrders = keyPath.includes('orders');

    for (const [key, value] of Object.entries(record)) {
      switch (key) {
        case 'addressLine':
          pushUnique(facts.addressLines, value);
          if (typeof value === 'string' && facts.userName === undefined) {
            // Production formats this as "<Name>: <address>".
            const colon = value.indexOf(':');
            if (colon > 0 && colon < 60) facts.userName = value.slice(0, colon).trim();
          }
          break;
        case 'phoneNumber':
          pushUnique(facts.phoneNumbers, value);
          break;
        case 'orderId':
          pushUnique(facts.orderIds, value);
          break;
        case 'restaurantName':
        case 'restaurantAreaName':
          // Public in search results, but a habit signal in order history.
          if (inOrders) pushUnique(facts.orderedFrom, value);
          break;
        case 'orderedItems':
          pushUnique(facts.orderedItems, value);
          break;
        case 'tid':
        case 'sid':
        case 'deviceId':
          pushUnique(facts.sessionIds, value);
          break;
        case 'id':
          // Address ids are account-scoped; catalogue ids are not.
          if (inAddresses) pushUnique(facts.addressIds, value);
          break;
        default:
          break;
      }
      visit(value, [...keyPath, key]);
    }
  };

  visit(payload, []);
  return facts;
}

// ─── building the substitution map ──────────────────────────────────────────

/**
 * Placeholders must contain no substring of any real token, or substitution
 * becomes self-defeating: a first pass writes the placeholder, a later pass
 * matches a real token *inside it*, and the scanner correctly reports a leak.
 * A run failed exactly this way — the placeholder city "Bengaluru" contains
 * "Bengal" from a real "West Bengal" address. Hence invented, non-geographic
 * words rather than plausible-sounding Indian place names.
 */
const SYNTHETIC_ADDRESS_LINES = [
  'Test User: 1 Fixture Street, Sampleton, Testcity 000001',
  'Test User: 2 Fixture Street, Sampleton, Testcity 000002',
  'Test User: 3 Fixture Street, Sampleton, Testcity 000003',
];

const SYNTHETIC_RESTAURANTS = ['Fixture Kitchen', 'Sampleton Eatery', 'Testcity Diner'];

/**
 * Generic geography words that identify nobody. Excluded from token extraction
 * so we neither substitute nor scan for them — substituting "Road" everywhere
 * would mangle the catalogue for no privacy gain.
 */
const GENERIC_PLACE_WORDS = new Set([
  'india', 'road', 'block', 'floor', 'near', 'opposite', 'main', 'cross',
  'layout', 'nagar', 'phase', 'street', 'lane', 'apartment', 'apartments',
  'building', 'tower', 'towers', 'colony', 'extension', 'stage', 'ward',
  'north', 'south', 'east', 'west', 'residency', 'house', 'flat', 'plot',
]);

/**
 * Distinctive words from the account's name and addresses — the things that
 * would identify a person or pin their location.
 *
 * CRITICAL INVARIANT: this is the single source of truth for BOTH substitution
 * and leak scanning. Because the scanner only looks for tokens the substituter
 * also replaces, a reported leak can only mean substitution genuinely failed —
 * never a false positive. The first recording run failed on exactly that
 * mismatch: "Noida" was scanned for but never substituted, and it legitimately
 * appears in public restaurant data.
 *
 * Geography is treated as identifying even where it shows up in catalogue data,
 * because a fixture recorded from a real account returns restaurants near that
 * account — which discloses the user's city just as surely as their address does.
 */
export function identifyingTokens(facts: AccountFacts): string[] {
  const tokens = new Set<string>();
  const collect = (text: string | undefined): void => {
    if (text === undefined) return;
    for (const word of text.split(/[^\p{L}\p{N}]+/u)) {
      // >= 4 chars, not a bare number, not generic geography.
      if (word.length < 4) continue;
      if (/^\d+$/.test(word)) continue;
      if (GENERIC_PLACE_WORDS.has(word.toLowerCase())) continue;
      tokens.add(word);
    }
  };
  collect(facts.userName);
  for (const line of facts.addressLines) collect(line);
  // Longest first so "Koramangala" is replaced before any shorter overlap.
  return [...tokens].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

export function buildSubstitutions(facts: AccountFacts): Substitution[] {
  const subs: Substitution[] = [];

  // Longest-first so a longer string is replaced before any substring of it.
  const add = (find: string, replace: string, label: string, caseInsensitive = false): void => {
    if (find.length === 0) return;
    if (subs.some((s) => s.find === find)) return;
    subs.push({ find, replace, label, ...(caseInsensitive ? { caseInsensitive } : {}) });
  };

  for (const [i, line] of facts.addressLines.entries()) {
    add(line, SYNTHETIC_ADDRESS_LINES[i % SYNTHETIC_ADDRESS_LINES.length]!, 'addressLine');
  }
  for (const [i, id] of facts.addressIds.entries()) {
    add(id, `addr_fixture_${String(i + 1).padStart(2, '0')}`, 'addressId');
  }
  for (const phone of facts.phoneNumbers) add(phone, '****0000', 'phoneNumber');
  for (const [i, id] of facts.orderIds.entries()) {
    add(id, String(9900000000000 + i), 'orderId');
  }
  for (const [i, name] of facts.orderedFrom.entries()) {
    add(name, SYNTHETIC_RESTAURANTS[i % SYNTHETIC_RESTAURANTS.length]!, 'orderHistoryRestaurant');
  }
  for (const items of facts.orderedItems) add(items, 'Placeholder Item (1)', 'orderedItems');
  for (const [i, id] of facts.sessionIds.entries()) {
    add(id, `session_fixture_${String(i + 1).padStart(2, '0')}`, 'sessionId');
  }
  // The name last, so full address lines (which contain it) match first.
  if (facts.userName !== undefined) add(facts.userName, 'Test User', 'userName');

  // Finally, every distinctive name/place word — including where it appears in
  // catalogue data, which is geographically correlated with the account.
  for (const [i, token] of identifyingTokens(facts).entries()) {
    add(token, `Region${i + 1}`, 'nameOrPlaceToken', true);
  }

  return subs.sort((a, b) => b.find.length - a.find.length);
}

// ─── applying it ────────────────────────────────────────────────────────────

export function applyToString(text: string, subs: readonly Substitution[]): string {
  let out = text;
  for (const sub of subs) {
    out = sub.caseInsensitive
      ? out.replace(new RegExp(escapeRegExp(sub.find), 'gi'), sub.replace)
      : out.split(sub.find).join(sub.replace);
  }
  return out;
}

/** The find values come from live data, so they can contain regex metacharacters. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Deep copy with every string passed through the substitution map. */
export function sanitize<T>(value: T, subs: readonly Substitution[]): T {
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return applyToString(node, subs);
    if (Array.isArray(node)) return node.map(walk);
    const record = asRecord(node);
    if (record) {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(record)) out[key] = walk(child);
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

// ─── verifying it worked ────────────────────────────────────────────────────

export interface Leak {
  token: string;
  label: string;
  /** A short window around the match, for the operator to inspect. */
  context: string;
}

/**
 * Last line of defence. Scans the serialized fixture for any value we intended
 * to remove, plus distinctive word-fragments of the user's name and addresses
 * in case one appeared in a field the substitution map never saw.
 *
 * Any hit means the fixture is NOT written.
 */
export function scanForLeaks(
  serialized: string,
  facts: AccountFacts,
  subs: readonly Substitution[],
): Leak[] {
  const leaks: Leak[] = [];
  const haystack = serialized.toLowerCase();

  const check = (token: string, label: string): void => {
    if (token.length < 4) return;
    const index = haystack.indexOf(token.toLowerCase());
    if (index < 0) return;
    leaks.push({
      token,
      label,
      context: serialized.slice(Math.max(0, index - 40), index + token.length + 40),
    });
  };

  // Every exact value we substituted must be gone. Because `buildSubstitutions`
  // already covers every token from `identifyingTokens`, this single pass checks
  // both whole values and distinctive fragments — and cannot false-positive.
  for (const sub of subs) check(sub.find, sub.label);

  return leaks;
}
