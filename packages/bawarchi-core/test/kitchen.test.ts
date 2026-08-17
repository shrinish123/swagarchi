import { describe, expect, it } from 'vitest';
import type { PantryItemRow } from '../src/db/schema.js';
import { compareCookVsOrder, comparisonTable, LINE_BALL_PAISE } from '../src/kitchen/arbitrage.js';
import { fetchPage, isPrivateAddress, socialText, stripMarkup } from '../src/kitchen/fetch-page.js';
import { describePlan, planRecipe, quantityTenths } from '../src/kitchen/recipe.js';
import { hasQuantities, kitchenTools } from '../src/kitchen/tools.js';
import { allocateProportionally, settle } from '../src/group/settle.js';
import { splitAcrossCap } from '../src/group/split.js';
import type { MemberBasket } from '../src/group/split.js';
import type { CartLineSnapshot } from '../src/proposal.js';

function shelf(
  name: string,
  unit: string,
  quantityTenths: number,
): PantryItemRow {
  return {
    id: `p_${name}`,
    userId: 'u',
    name,
    category: null,
    unit,
    quantityTenths,
    thresholdTenths: 5,
    restockTenths: 50,
    lastSpinId: null,
    updatedAt: 0,
  };
}

// ─── recipe ─────────────────────────────────────────────────────────────────

describe('planRecipe', () => {
  it('skips what the house already has enough of', () => {
    const plan = planRecipe(
      [{ name: 'Milk', quantity: '1', unit: 'l' }],
      [shelf('milk', 'l', 20)],
    );
    expect(plan.toBuy).toHaveLength(0);
    expect(plan.skipped[0]?.reason).toBe('in-stock');
  });

  it('buys only the shortfall when the pantry is short', () => {
    const plan = planRecipe(
      [{ name: 'milk', quantity: '2', unit: 'l' }],
      [shelf('milk', 'l', 5)],
    );
    expect(plan.toBuy).toHaveLength(1);
    expect(plan.toBuy[0]?.reason).toBe('short');
    expect(plan.toBuy[0]?.shortfall).toBe('1.5l');
  });

  it('refuses to convert units, and says so instead of guessing', () => {
    const plan = planRecipe(
      [{ name: 'milk', quantity: '2', unit: 'cups' }],
      [shelf('milk', 'l', 20)],
    );
    expect(plan.toBuy[0]?.reason).toBe('unit-mismatch');
    expect(describePlan(plan)).toContain('different unit');
  });

  it('buys anything the pantry does not track', () => {
    const plan = planRecipe([{ name: 'paneer', quantity: '200', unit: 'g' }], []);
    expect(plan.toBuy[0]?.reason).toBe('not-tracked');
  });

  it('assumes the house has unmeasurable staples it already tracks', () => {
    const plan = planRecipe(
      [{ name: 'salt', quantity: 'a pinch' }],
      [shelf('salt', 'kg', 10)],
    );
    expect(plan.toBuy).toHaveLength(0);
  });

  it('matches names the way the pantry stores them', () => {
    const plan = planRecipe(
      [{ name: '  MILK  ', quantity: '1', unit: 'l' }],
      [shelf('milk', 'l', 20)],
    );
    expect(plan.toBuy).toHaveLength(0);
  });

  it('tells the household when nothing needs buying', () => {
    const plan = planRecipe([{ name: 'milk', quantity: '1', unit: 'l' }], [shelf('milk', 'l', 20)]);
    expect(describePlan(plan)).toMatch(/already in the pantry/i);
  });
});

describe('quantityTenths', () => {
  it('reads a leading number and ignores the words after it', () => {
    expect(quantityTenths('2')).toBe(20);
    expect(quantityTenths('1.5')).toBe(15);
    expect(quantityTenths('2 large')).toBe(20);
  });

  it('returns nothing for amounts that are not amounts', () => {
    expect(quantityTenths('a pinch')).toBeUndefined();
    expect(quantityTenths('to taste')).toBeUndefined();
    expect(quantityTenths('')).toBeUndefined();
    expect(quantityTenths(undefined)).toBeUndefined();
  });
});

// ─── SSRF guards ────────────────────────────────────────────────────────────

describe('isPrivateAddress', () => {
  it('refuses everything off the public internet', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254', // cloud metadata — the one that matters
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:127.0.0.1', // v4-mapped loopback
      'not-an-ip',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('allows ordinary public addresses', () => {
    for (const address of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700::1111']) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });
});

describe('fetchPage', () => {
  const neverCalled = (): never => {
    throw new Error('fetch should not have been reached');
  };

  it('refuses a non-http scheme without resolving anything', async () => {
    const result = await fetchPage('file:///etc/passwd', { fetchImpl: neverCalled });
    expect(result).toEqual({ ok: false, reason: 'file: links are not supported' });
  });

  it('refuses a hostname that resolves into a private network', async () => {
    const result = await fetchPage('https://recipes.example/x', {
      resolve: () => Promise.resolve(['169.254.169.254']),
      fetchImpl: neverCalled,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/private network/);
  });

  it('refuses when any resolved address is private, not just the first', async () => {
    const result = await fetchPage('https://recipes.example/x', {
      resolve: () => Promise.resolve(['93.184.216.34', '127.0.0.1']),
      fetchImpl: neverCalled,
    });
    expect(result.ok).toBe(false);
  });

  it('checks an IP literal without going near DNS', async () => {
    const result = await fetchPage('http://127.0.0.1:8080/', {
      resolve: neverCalled,
      fetchImpl: neverCalled,
    });
    expect(result.ok).toBe(false);
  });

  it('reads a public page and strips it to text', async () => {
    const html = '<html><head><style>x{}</style></head><body><h1>Dal</h1><li>1 cup toor dal</li></body></html>';
    const result = await fetchPage('https://recipes.example/dal', {
      resolve: () => Promise.resolve(['93.184.216.34']),
      fetchImpl: () =>
        Promise.resolve(
          new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
        ),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain('toor dal');
      expect(result.text).not.toContain('<h1>');
      expect(result.text).not.toContain('x{}');
    }
  });

  it('caps an enormous page rather than buffering it', async () => {
    const result = await fetchPage('https://recipes.example/big', {
      maxBytes: 100,
      resolve: () => Promise.resolve(['93.184.216.34']),
      fetchImpl: () =>
        Promise.resolve(
          new Response('x'.repeat(10_000), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        ),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.truncated).toBe(true);
      expect(result.text.length).toBeLessThanOrEqual(100);
    }
  });

  it('will not follow a redirect', async () => {
    const result = await fetchPage('https://recipes.example/r', {
      resolve: () => Promise.resolve(['93.184.216.34']),
      fetchImpl: () => Promise.reject(new TypeError('unexpected redirect')),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/redirect/);
  });
});

describe('stripMarkup', () => {
  it('keeps list structure readable', () => {
    expect(stripMarkup('<li>a</li><li>b</li>')).toBe('a\nb');
  });

  it('decodes the entities that appear in recipes', () => {
    expect(stripMarkup('salt &amp; pepper')).toBe('salt & pepper');
  });
});

// ─── arbitrage ──────────────────────────────────────────────────────────────

describe('compareCookVsOrder', () => {
  it('divides the grocery basket across the servings it yields', () => {
    // ₹400 of shopping for four portions is ₹100 a portion, not ₹400.
    const result = compareCookVsOrder(
      { ingredientsPaise: 40_000, servings: 4, minutes: 40 },
      { totalPaise: 32_000, servings: 1, minutes: 30 },
    );
    expect(result.cookPerServingPaise).toBe(10_000);
    expect(result.orderPerServingPaise).toBe(32_000);
    expect(result.verdict).toBe('cook');
    expect(result.totalSavingPaise).toBe(88_000);
  });

  it('does not count pantry stock as a cost', () => {
    const result = compareCookVsOrder(
      { ingredientsPaise: 12_000, servings: 2, pantryCreditPaise: 18_000 },
      { totalPaise: 30_000, servings: 1 },
    );
    // Only the 12,000 actually being spent divides into the per-serving cost.
    expect(result.cookPerServingPaise).toBe(6_000);
    expect(result.pantryNote).toContain('already in the pantry');
  });

  it('calls a close one a draw instead of inventing a winner', () => {
    const result = compareCookVsOrder(
      { ingredientsPaise: 29_000, servings: 1 },
      { totalPaise: 30_000, servings: 1 },
    );
    expect(result.verdict).toBe('line-ball');
    expect(Math.abs(result.savingPerServingPaise)).toBeLessThan(LINE_BALL_PAISE);
  });

  it('recommends ordering when cooking is dearer', () => {
    const result = compareCookVsOrder(
      { ingredientsPaise: 60_000, servings: 1, minutes: 50 },
      { totalPaise: 25_000, servings: 1, minutes: 30 },
    );
    expect(result.verdict).toBe('order');
    expect(result.savingPerServingPaise).toBeLessThan(0);
  });

  it('reports time as a fact and never prices it', () => {
    const result = compareCookVsOrder(
      { ingredientsPaise: 10_000, servings: 2, minutes: 45 },
      { totalPaise: 30_000, servings: 1, minutes: 25 },
    );
    expect(result.extraMinutes).toBe(20);
    expect(result.summary).toContain('20 minutes');
  });

  it('treats a nonsense serving count as one rather than dividing by zero', () => {
    const result = compareCookVsOrder(
      { ingredientsPaise: 10_000, servings: 0 },
      { totalPaise: 10_000, servings: 0 },
    );
    expect(Number.isFinite(result.cookPerServingPaise)).toBe(true);
    expect(result.cookPerServingPaise).toBe(10_000);
  });
});

// ─── group split ────────────────────────────────────────────────────────────

function basket(member: string, subtotalPaise: number): MemberBasket {
  const line: CartLineSnapshot = {
    id: `i_${member}`,
    name: `${member}'s meal`,
    quantity: 1,
    linePaise: subtotalPaise,
  };
  return { member, lines: [line], subtotalPaise };
}

describe('splitAcrossCap', () => {
  it('leaves a small order as one', () => {
    const result = splitAcrossCap([basket('asha', 20_000), basket('biju', 30_000)]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.orders).toHaveLength(1);
  });

  it('splits past the cap and keeps every order under it', () => {
    const baskets = [
      basket('asha', 40_000),
      basket('biju', 45_000),
      basket('chandra', 38_000),
      basket('deepa', 42_000),
    ];
    const result = splitAcrossCap(baskets);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.orders.length).toBeGreaterThan(1);
    for (const order of result.orders) {
      expect(order.totalPaise).toBeLessThan(100_000);
    }
  });

  it('never splits one person across two orders', () => {
    const baskets = [
      basket('asha', 60_000),
      basket('biju', 55_000),
      basket('chandra', 30_000),
    ];
    const result = splitAcrossCap(baskets);
    if (!result.ok) throw new Error('expected a split');

    const seen = new Set<string>();
    for (const order of result.orders) {
      for (const member of order.members) {
        expect(seen.has(member), `${member} appears twice`).toBe(false);
        seen.add(member);
      }
    }
    expect(seen.size).toBe(3);
  });

  it('accounts for every rupee and every line', () => {
    const baskets = [basket('asha', 60_000), basket('biju', 55_000), basket('chandra', 30_000)];
    const result = splitAcrossCap(baskets);
    if (!result.ok) throw new Error('expected a split');

    const total = result.orders.reduce((sum, o) => sum + o.totalPaise, 0);
    const lines = result.orders.reduce((sum, o) => sum + o.lines.length, 0);
    expect(total).toBe(145_000);
    expect(lines).toBe(3);
  });

  it('refuses when one person alone is over the cap', () => {
    const result = splitAcrossCap([basket('asha', 120_000), basket('biju', 20_000)]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('member-over-cap');
      expect(result.member).toBe('asha');
    }
  });

  it('is deterministic for the same input', () => {
    const baskets = [
      basket('deepa', 42_000),
      basket('asha', 42_000),
      basket('biju', 45_000),
      basket('chandra', 38_000),
    ];
    const first = splitAcrossCap(baskets);
    const second = splitAcrossCap([...baskets].reverse());
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});

// ─── settlement ─────────────────────────────────────────────────────────────

describe('allocateProportionally', () => {
  it('sums to exactly the total, with no paise invented or lost', () => {
    const parts = allocateProportionally([100, 100, 100], 1_000);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(1_000);
  });

  it('handles a total that does not divide evenly', () => {
    // 1000/3 each — the two leftover paise go to the earliest indices.
    expect(allocateProportionally([1, 1, 1], 1_000)).toEqual([334, 333, 333]);
  });

  it('splits equally when nobody ordered anything', () => {
    expect(allocateProportionally([0, 0, 0], 100)).toEqual([34, 33, 33]);
  });

  it('is proportional, not equal', () => {
    expect(allocateProportionally([50_000, 12_000], 62_000)).toEqual([50_000, 12_000]);
  });

  it('holds the invariant across many awkward totals', () => {
    for (let total = 0; total < 500; total += 7) {
      for (const weights of [[3, 5, 11], [1, 1], [7, 0, 2], [100]]) {
        const parts = allocateProportionally(weights, total);
        expect(parts.reduce((a, b) => a + b, 0), `${weights.join(",")} / ${total}`).toBe(total);
        expect(parts.every((p) => p >= 0)).toBe(true);
      }
    }
  });
});

describe('settle', () => {
  it('shares fees by what each person ordered, not equally', () => {
    const result = settle(
      [
        { member: 'asha', subtotalPaise: 50_000 },
        { member: 'biju', subtotalPaise: 10_000 },
      ],
      66_000, // ₹60 of food plus ₹60 of fees
      'asha',
    );

    const asha = result.shares.find((s) => s.member === 'asha')!;
    const biju = result.shares.find((s) => s.member === 'biju')!;

    // Asha ordered five-sixths, so she carries five-sixths of the ₹60.
    expect(asha.adjustmentPaise).toBe(5_000);
    expect(biju.adjustmentPaise).toBe(1_000);
    expect(asha.owedPaise + biju.owedPaise).toBe(66_000);
  });

  it('shares a discount the same way, with the sign flipped', () => {
    const result = settle(
      [
        { member: 'asha', subtotalPaise: 40_000 },
        { member: 'biju', subtotalPaise: 40_000 },
      ],
      70_000,
      'asha',
    );
    expect(result.adjustmentPaise).toBe(-10_000);
    for (const share of result.shares) expect(share.adjustmentPaise).toBe(-5_000);
  });

  it('always sums to what was actually charged', () => {
    for (const charged of [1, 999, 66_667, 100_001]) {
      const result = settle(
        [
          { member: 'a', subtotalPaise: 3_333 },
          { member: 'b', subtotalPaise: 11_111 },
          { member: 'c', subtotalPaise: 7 },
        ],
        charged,
        'a',
      );
      const sum = result.shares.reduce((total, s) => total + s.owedPaise, 0);
      expect(sum, `charged ${charged}`).toBe(charged);
    }
  });
});

/**
 * Reading a shared reel.
 *
 * The caption is the recipe, and it is not in the body — a signed-out fetch of
 * a reel gets a login wall, while `og:description` still carries the text
 * because that is what link previews render.
 */
describe('socialText', () => {
  const reel = `<html><head>
    <meta property="og:title" content="Curd Rice in 10 mins" />
    <meta property="og:description" content="1 cup rice, 2 cups curd, 1 tsp salt, mustard seeds, curry leaves, ginger. Boil the rice soft, cool it, mix the curd in." />
    </head><body><div>Log in to Instagram</div></body></html>`;

  it('reads the caption out of the head', () => {
    const text = socialText(reel);
    expect(text).toContain('Curd Rice in 10 mins');
    expect(text).toContain('2 cups curd');
    expect(text).toContain('curry leaves');
  });

  it('matches whichever order the attributes come in', () => {
    const reversed = `<meta content="${'x'.repeat(60)}" property="og:description">`;
    expect(socialText(reversed)).toContain('x'.repeat(60));
  });

  it('accepts name= as well as property=, which some sites use', () => {
    const named = `<meta name="og:description" content="${'y'.repeat(60)}">`;
    expect(socialText(named)).toContain('y'.repeat(60));
  });

  it('stays quiet when there is nothing worth having', () => {
    // An ordinary page's og:description is a one-line blurb the body already
    // says better; stapling it on top is noise.
    expect(socialText('<meta property="og:description" content="A recipe blog.">')).toBeUndefined();
    expect(socialText('<html><body>no tags</body></html>')).toBeUndefined();
  });

  it('decodes hex entities, which these pages emit constantly', () => {
    const html = `<meta property="og:description" content="rice &#x2022; curd &#x27;fresh&#x27; &#x2022; salt and a tempering of seeds">`;
    const text = socialText(html) ?? '';
    expect(text).toContain('•');
    expect(text).toContain("'fresh'");
    expect(text).not.toContain('&#x');
  });
});

describe('fetchPage keeps the caption', () => {
  it('puts the caption above the login wall, not instead of the page', async () => {
    const html = `<html><head>
      <meta property="og:title" content="Curd Rice" />
      <meta property="og:description" content="1 cup rice, 2 cups curd, salt, mustard seeds, curry leaves - a quick south indian lunch" />
      </head><body><p>Log in to see this reel</p></body></html>`;
    const result = await fetchPage('https://www.instagram.com/reel/abc123/', {
      fetchImpl: () =>
        Promise.resolve(new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })),
      resolve: () => Promise.resolve(['93.184.216.34']),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text).toContain('2 cups curd');
    // The body is still there. The caption is additive, not a replacement.
    expect(result.text).toContain('Log in to see this reel');
    expect(result.text.indexOf('2 cups curd')).toBeLessThan(result.text.indexOf('Log in'));
  });
});

describe('hasQuantities', () => {
  it('recognises a real ingredient list', () => {
    expect(hasQuantities('1 cup rice, 2 cups curd, 1 tsp salt')).toBe(true);
    expect(hasQuantities('500 g paneer\n250ml cream')).toBe(true);
    expect(hasQuantities('1/2 kg mutton and 2 tbsp ghee')).toBe(true);
  });

  it('is not fooled by a caption that promises a recipe', () => {
    // The dangerous input: reads like content, contains none.
    expect(hasQuantities('the BEST paneer ever 🔥 save this!! full recipe in the video')).toBe(false);
  });

  it('needs two, so one stray number is not a recipe', () => {
    expect(hasQuantities('ready in 20 min — link in bio')).toBe(false);
  });
});

/**
 * Following redirects without reopening the SSRF hole.
 *
 * The reason these were refused before was a real one: a public URL that 302s
 * to a link-local address defeats a resolve-then-fetch check. The refusal also
 * broke the ordinary case — a reel shared out of the Instagram app arrives as
 * `instagram.com/...` and 301s to `www.` — so the common link failed while the
 * guard did nothing. These pin both halves.
 */
describe('fetchPage redirects', () => {
  // Every call in these tests passes a string; narrow it once rather than
  // stringifying something whose toString is not meaningful.
  const href = (input: unknown): string => (typeof input === 'string' ? input : String(input));
  const page = (body: string) =>
    new Response(body, { status: 200, headers: { 'content-type': 'text/html' } });
  const moved = (to: string, status = 301) =>
    new Response('', { status, headers: { location: to } });

  it('follows the www canonicalisation a shared reel actually uses', async () => {
    const seen: string[] = [];
    const result = await fetchPage('https://instagram.com/reel/abc/', {
      fetchImpl: (input) => {
        const url = href(input);
        seen.push(url);
        return Promise.resolve(
          url.startsWith('https://instagram.com')
            ? moved('https://www.instagram.com/reel/abc/')
            : page('<p>1 cup rice, 2 cups curd</p>'),
        );
      },
      resolve: () => Promise.resolve(['93.184.216.34']),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain('2 cups curd');
      expect(result.finalUrl).toBe('https://www.instagram.com/reel/abc/');
    }
    expect(seen).toHaveLength(2);
  });

  it('refuses a redirect into a private address, which is the whole point', async () => {
    const result = await fetchPage('https://harmless.example/start', {
      fetchImpl: (input) =>
        Promise.resolve(
          href(input).includes('harmless')
            ? moved('http://169.254.169.254/latest/meta-data/', 302)
            : page('secrets'),
        ),
      // The first host is public; the metadata address is not. The guard has to
      // run on the *target* to catch this.
      resolve: (hostname) =>
        Promise.resolve(hostname === 'harmless.example' ? ['93.184.216.34'] : ['169.254.169.254']),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/private network/);
  });

  it('refuses a scheme change on the way through', async () => {
    const result = await fetchPage('https://harmless.example/start', {
      fetchImpl: () => Promise.resolve(moved('file:///etc/passwd')),
      resolve: () => Promise.resolve(['93.184.216.34']),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/not supported/);
  });

  it('gives up on a redirect loop rather than spinning', async () => {
    const result = await fetchPage('https://loop.example/a', {
      fetchImpl: () => Promise.resolve(moved('https://loop.example/a')),
      resolve: () => Promise.resolve(['93.184.216.34']),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/too many times/);
  });

  it('handles a relative Location, which is legal and common', async () => {
    const result = await fetchPage('https://site.example/reel/abc', {
      fetchImpl: (input) =>
        Promise.resolve(
          href(input).endsWith('/reel/abc')
            ? moved('/reels/abc/')
            : page('<p>500 g paneer, 2 tbsp ghee</p>'),
        ),
      resolve: () => Promise.resolve(['93.184.216.34']),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.finalUrl).toBe('https://site.example/reels/abc/');
  });
});

describe('comparisonTable', () => {
  const cheaper = compareCookVsOrder(
    { ingredientsPaise: 24_500, servings: 3, minutes: 60 },
    { totalPaise: 18_000, servings: 1, minutes: 30 },
  );

  it('puts the two numbers under each other, in monospace', () => {
    const table = comparisonTable(cheaper);
    // The fences are what make WhatsApp align the columns at all.
    expect(table.startsWith('```')).toBe(true);
    expect(table.endsWith('```')).toBe(true);
    const [cook, order] = table.split('\n').filter((l) => /₹/.test(l));
    // Same column, so the comparison is a glance rather than a parse.
    expect(cook!.indexOf('₹')).toBe(order!.indexOf('₹'));
  });

  it('states the gap rather than leaving it to be subtracted', () => {
    expect(comparisonTable(cheaper)).toMatch(/Cook saves ₹98/);
  });

  it('claims no winner when it is line-ball', () => {
    const level = compareCookVsOrder(
      { ingredientsPaise: 17_000, servings: 1 },
      { totalPaise: 18_000, servings: 1 },
    );
    expect(comparisonTable(level)).not.toMatch(/saves/);
  });

  it('takes the labels it is given, truncated to fit a phone', () => {
    const table = comparisonTable(cheaper, { cook: 'Ghar pe', order: 'Chinese Wok Sector 18' });
    expect(table).toContain('Ghar pe');
    // A wrapped monospace table is worse than the prose it replaced.
    for (const line of table.split('\n')) expect(line.length).toBeLessThanOrEqual(34);
  });
});

describe('the time clause', () => {
  it('does not claim the meal cooks itself when cooking is the faster option', () => {
    // extraMinutes is max(0, cook - order), so a faster cook gives 0 — which
    // read as "for about 0 minutes' work".
    const fasterToCook = compareCookVsOrder(
      { ingredientsPaise: 24_500, servings: 3, minutes: 25 },
      { totalPaise: 18_000, servings: 1, minutes: 30 },
    );
    expect(fasterToCook.summary).not.toMatch(/0 minutes/);
    expect(fasterToCook.summary).toContain('Cooking saves');
  });

  it('still reports the extra time when cooking really is slower', () => {
    const slower = compareCookVsOrder(
      { ingredientsPaise: 24_500, servings: 3, minutes: 60 },
      { totalPaise: 18_000, servings: 1, minutes: 30 },
    );
    expect(slower.summary).toMatch(/30 minutes/);
  });
});

describe('compare_cook_vs_order reads the cart', () => {
  /**
   * A ₹457 basket was compared as ₹192 a plate, because the figure was one the
   * model typed. It passed the grounding check — the tool echoes its inputs, so
   * the number genuinely appeared in a tool result — which is the limit of that
   * check worth remembering: it proves where a number came from, not that it is
   * right.
   */
  const store = { pantryFor: () => [] };
  const tool = (call?: unknown) =>
    kitchenTools({ store, ...(call ? { call: call as never } : {}) }).find(
      (t) => t.definition.name === 'compare_cook_vs_order',
    )!;

  const cartOf = (rupees: number) =>
    Promise.resolve({
      ok: true as const,
      data: {
        items: [{ spinId: 'a', itemName: 'Onion', quantity: 1, discountedFinalPrice: rupees }],
        cartTotalAmount: `₹${rupees}`,
      },
    });

  it('uses the cart total when it disagrees with what was passed', async () => {
    const out = String(
      await tool(() => cartOf(457)).run({
        ingredientsRupees: 192,
        servings: 2,
        orderRupees: 229,
      }),
    );
    // The cart wins, and says so — a silent substitution would leave the
    // household holding two totals with no idea which is real.
    expect(out).toMatch(/Used the cart's own total/);
    expect(out).toContain('457');
  });

  it('says nothing when the number already matches', async () => {
    const out = String(
      await tool(() => cartOf(457)).run({
        ingredientsRupees: 457,
        servings: 2,
        orderRupees: 229,
      }),
    );
    expect(out).not.toMatch(/Used the cart/);
  });

  it('still works with no Swiggy call wired, as in tests and triggers', async () => {
    const out = String(
      await tool().run({ ingredientsRupees: 300, servings: 2, orderRupees: 229 }),
    );
    expect(out).toMatch(/Verdict:/);
  });

  it('ignores an empty cart rather than comparing against zero', async () => {
    const out = String(
      await tool(() => Promise.resolve({ ok: true as const, data: { cartAbsent: true, items: [] } })).run(
        { ingredientsRupees: 300, servings: 2, orderRupees: 229 },
      ),
    );
    expect(out).not.toMatch(/Used the cart/);
    expect(out).toMatch(/Verdict:/);
  });
});
