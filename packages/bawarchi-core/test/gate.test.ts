import { describe, expect, it, vi } from 'vitest';
import { readButton, readText, CONFIRM_BUTTON_ID, REJECT_BUTTON_ID } from '../src/assent.js';
import { ConfirmationGate, isConfirmationToken } from '../src/gate.js';
import type { ConfirmationToken } from '../src/gate.js';
import { createProposal, hashCart } from '../src/proposal.js';
import type { ProposalStore } from '../src/proposal-store.js';
import type { CartSnapshot } from '../src/proposal.js';

/**
 * The gate is the one thing in this product that must not have a bug. Every
 * test here is written against a specific way a real person gets charged for
 * food they did not agree to.
 */

const USER = '+919000000000';

const CART: CartSnapshot = {
  restaurantId: 'rest_42',
  lines: [{ id: 'item_101', name: 'Chicken Biryani', quantity: 1, linePaise: 34900 }],
  totalPaise: 36900,
};

function setup(overrides: { now?: () => number } = {}) {
  const gate = new ConfirmationGate({ now: overrides.now ?? (() => 1_000) });
  const proposal = gate.propose(
    createProposal({
        addressId: 'addr_home',
      id: 'p1',
      actorId: USER,
      kind: 'food_order',
      summary: 'Chicken Biryani — ₹369',
      cart: CART,
      now: overrides.now?.() ?? 1_000,
    }),
  );
  return { gate, proposal };
}

const yes = readButton(CONFIRM_BUTTON_ID);
const readCart = (cart: CartSnapshot = CART) => (): Promise<CartSnapshot> => Promise.resolve(cart);

describe('the gate: nothing executes without a real yes', () => {
  it('executes on the happy path', async () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) return;

    const perform = vi.fn<() => Promise<string>>().mockResolvedValue('order-1');
    const result = await gate.execute(confirmed.token, readCart(), perform);

    expect(result).toEqual({ status: 'executed', value: 'order-1' });
    expect(perform).toHaveBeenCalledTimes(1);
    expect(gate.get('p1')?.status).toBe('executed');
  });

  it('refuses to mint a token from an unclear message', () => {
    const { gate, proposal } = setup();
    // The dangerous middle ground. "hmm maybe" must never become an order.
    for (const text of ['hmm maybe', 'what is in it', 'how much', 'yes but make it two']) {
      const result = gate.confirm(proposal.id, readText(text), USER);
      expect(result.ok, `"${text}" must not confirm`).toBe(false);
    }
    expect(gate.get('p1')?.status).toBe('pending');
  });

  it('records a rejection and will not confirm afterwards', () => {
    const { gate, proposal } = setup();
    expect(gate.confirm(proposal.id, readText('no thanks'), USER).ok).toBe(false);
    expect(gate.get('p1')?.status).toBe('rejected');
    // A later yes cannot revive a rejected proposal.
    const late = gate.confirm(proposal.id, yes, USER);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.reason).toBe('not-pending');
  });

  it('will not confirm a proposal that has aged out', () => {
    let clock = 1_000;
    const gate = new ConfirmationGate({ now: () => clock });
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p1', actorId: USER, kind: 'food_order', summary: 's', cart: CART, now: clock }),
    );
    // A yes to a tiffin suggestion from hours ago is not consent to order now.
    clock += 20 * 60 * 1000;
    const result = gate.confirm('p1', yes, USER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('proposal-expired');
  });
});

describe('the gate: only the person asked may answer', () => {
  it('refuses a yes from anyone else', () => {
    // Looks redundant in a one-to-one chat. It is not: group ordering puts
    // several people in one thread, and without this any member could confirm
    // a proposal that spends someone else's money.
    const { gate, proposal } = setup();
    const result = gate.confirm(proposal.id, yes, '+919111111111');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('wrong-actor');
    // Untouched — a stranger cannot even reject it.
    expect(gate.get('p1')?.status).toBe('pending');
  });

  it('checks the actor before the assent, so a stranger cannot reject either', () => {
    const { gate, proposal } = setup();
    gate.confirm(proposal.id, readText('no'), '+919111111111');
    expect(gate.get('p1')?.status).toBe('pending');
    // …and the rightful owner can still confirm afterwards.
    expect(gate.confirm(proposal.id, yes, USER).ok).toBe(true);
  });

  it('records who authorised the order', () => {
    const { gate, proposal } = setup();
    gate.confirm(proposal.id, yes, USER);
    const confirmed = gate.auditLog.find((e) => e.event === 'confirmed');
    expect(confirmed?.detail).toContain(USER);
  });
});

describe('the gate: a token cannot be forged', () => {
  it('rejects a hand-made object shaped exactly like a token', async () => {
    const { gate, proposal } = setup();
    // The realistic attack is not malice — it is an LLM or a refactor
    // constructing something token-shaped because the type looked satisfiable.
    const forged = {
      id: 'forged',
      proposalId: proposal.id,
      cartHash: hashCart(CART),
      confirmedAt: 1_000,
      expiresAt: 9_999_999,
      evidence: 'trust me',
      via: 'text',
    } as unknown as ConfirmationToken;

    expect(isConfirmationToken(forged)).toBe(false);

    const perform = vi.fn();
    const result = await gate.execute(forged, readCart(), perform);
    expect(result.status).toBe('refused');
    expect(perform).not.toHaveBeenCalled();
  });

  it('accepts only tokens this gate minted', () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');
    expect(isConfirmationToken(confirmed.token)).toBe(true);
  });

  it('will not honour a token from a different gate', async () => {
    const a = setup();
    const b = setup();
    const confirmed = a.gate.confirm(a.proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const perform = vi.fn();
    // Real shape, real brand — but b never issued it, so b has no record.
    const result = await b.gate.execute(confirmed.token, readCart(), perform);
    expect(result.status).toBe('refused');
    expect(perform).not.toHaveBeenCalled();
  });
});

describe('the gate: one yes buys exactly one order', () => {
  it('spends the token on first use', async () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const perform = vi.fn<() => Promise<string>>().mockResolvedValue('order-1');
    await gate.execute(confirmed.token, readCart(), perform);
    const replay = await gate.execute(confirmed.token, readCart(), perform);

    expect(replay.status).toBe('refused');
    if (replay.status === 'refused') expect(replay.reason).toBe('token-spent');
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it('survives a double-tap in the same tick', async () => {
    // Two taps racing is the ordinary case, not the exotic one. The token is
    // consumed synchronously before any await precisely for this.
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const perform = vi.fn<() => Promise<string>>().mockResolvedValue('order-1');
    const [first, second] = await Promise.all([
      gate.execute(confirmed.token, readCart(), perform),
      gate.execute(confirmed.token, readCart(), perform),
    ]);

    const executed = [first, second].filter((r) => r.status === 'executed');
    expect(executed).toHaveLength(1);
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it('will not mint a second token for the same proposal', () => {
    const { gate, proposal } = setup();
    expect(gate.confirm(proposal.id, yes, USER).ok).toBe(true);
    const again = gate.confirm(proposal.id, yes, USER);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toBe('already-confirmed');
  });

  it('expires a token that is confirmed but never acted on', async () => {
    let clock = 1_000;
    const gate = new ConfirmationGate({ now: () => clock, tokenTtlMs: 60_000 });
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p1', actorId: USER, kind: 'food_order', summary: 's', cart: CART, now: clock }),
    );
    const confirmed = gate.confirm('p1', yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    clock += 61_000;
    const perform = vi.fn();
    const result = await gate.execute(confirmed.token, readCart(), perform);
    expect(result.status).toBe('refused');
    expect(perform).not.toHaveBeenCalled();
  });
});

describe('the gate: consent is to a specific cart', () => {
  it('refuses when the cart total moved', async () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    // A price rise between yes and place. The user agreed to ₹369.
    const dearer: CartSnapshot = { ...CART, totalPaise: 41900 };
    const perform = vi.fn();
    const result = await gate.execute(confirmed.token, readCart(dearer), perform);

    expect(result.status).toBe('stale');
    expect(perform).not.toHaveBeenCalled();
    expect(gate.get('p1')?.status).toBe('stale');
  });

  it('refuses when the user edited the cart in the Swiggy app', async () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const edited: CartSnapshot = {
      ...CART,
      lines: [{ id: 'item_101', name: 'Chicken Biryani', quantity: 3, linePaise: 104700 }],
      totalPaise: 106700,
    };
    const result = await gate.execute(confirmed.token, readCart(edited), vi.fn());
    expect(result.status).toBe('stale');
  });

  it('refuses when only the variant changed, at the same price', async () => {
    // The subtle one: same money, different food. A hash over the total alone
    // would let this through.
    const withOption: CartSnapshot = {
      ...CART,
      lines: [{ ...CART.lines[0]!, options: ['var_family'] }],
    };
    const gate = new ConfirmationGate({ now: () => 1_000 });
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p1', actorId: USER, kind: 'food_order', summary: 's', cart: withOption, now: 1_000 }),
    );
    const confirmed = gate.confirm('p1', yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const swapped: CartSnapshot = {
      ...CART,
      lines: [{ ...CART.lines[0]!, options: ['var_single'] }],
    };
    const result = await gate.execute(confirmed.token, readCart(swapped), vi.fn());
    expect(result.status).toBe('stale');
  });

  it('refuses when the cart cannot be read at all', async () => {
    // Not knowing is not the same as unchanged. Placing blind is how the wrong
    // cart gets ordered.
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const perform = vi.fn();
    const result = await gate.execute(confirmed.token, () => Promise.resolve(undefined), perform);
    expect(result.status).toBe('refused');
    if (result.status === 'refused') expect(result.reason).toBe('cart-unavailable');
    expect(perform).not.toHaveBeenCalled();
  });

  it('does NOT go stale on cosmetic reordering', async () => {
    // A gate that fires on noise gets routed around. Line and option order
    // must not count as a change.
    const twoLines: CartSnapshot = {
      restaurantId: 'rest_42',
      lines: [
        { id: 'item_101', name: 'Biryani', quantity: 1, linePaise: 34900, options: ['b', 'a'] },
        { id: 'item_105', name: 'Naan', quantity: 2, linePaise: 13000 },
      ],
      totalPaise: 47900,
    };
    const reordered: CartSnapshot = {
      restaurantId: 'rest_42',
      lines: [
        { id: 'item_105', name: 'Naan', quantity: 2, linePaise: 13000 },
        { id: 'item_101', name: 'Biryani', quantity: 1, linePaise: 34900, options: ['a', 'b'] },
      ],
      totalPaise: 47900,
    };
    expect(hashCart(twoLines)).toBe(hashCart(reordered));

    const gate = new ConfirmationGate({ now: () => 1_000 });
    gate.propose(
      createProposal({ addressId: 'addr_home', id: 'p1', actorId: USER, kind: 'food_order', summary: 's', cart: twoLines, now: 1_000 }),
    );
    const confirmed = gate.confirm('p1', yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');

    const result = await gate.execute(confirmed.token, readCart(reordered), () =>
      Promise.resolve('ok'),
    );
    expect(result.status).toBe('executed');
  });
});

describe('the gate: audit trail', () => {
  it('records every decision, including the evidence for the yes', async () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, readText('yes please'), USER);
    if (!confirmed.ok) throw new Error('expected a token');
    await gate.execute(confirmed.token, readCart(), () => Promise.resolve('order-1'));

    const events = gate.auditLog.map((e) => e.event);
    expect(events).toEqual(['proposed', 'confirmed', 'executed']);
    // What the human actually typed is preserved — "the model said it was
    // fine" is not an acceptable answer to "why was this ordered".
    expect(gate.auditLog[1]?.detail).toContain('yes please');
  });

  it('records a refusal on a spent token', async () => {
    const { gate, proposal } = setup();
    const confirmed = gate.confirm(proposal.id, yes, USER);
    if (!confirmed.ok) throw new Error('expected a token');
    await gate.execute(confirmed.token, readCart(), () => Promise.resolve(1));
    await gate.execute(confirmed.token, readCart(), () => Promise.resolve(1));

    expect(gate.auditLog.some((e) => e.event === 'refused' && e.detail === 'token-spent')).toBe(true);
  });
});

describe('assent parsing', () => {
  it('accepts unambiguous yes, in English and Hinglish', () => {
    for (const text of ['yes', 'Yes!', 'ok', 'sure', 'go ahead', 'haan', 'kar do', 'yes please']) {
      expect(readText(text).kind, text).toBe('affirmative');
    }
  });

  it('reads no as no', () => {
    for (const text of ['no', 'nope', 'not now', 'no thanks', 'cancel', 'nahi', 'later']) {
      expect(readText(text).kind, text).toBe('negative');
    }
  });

  it('treats change requests as unclear, never as yes', () => {
    // Each of these contains an affirmative token but is not consent to the
    // cart as proposed.
    for (const text of [
      'yes but make it two',
      'ok change the restaurant',
      'sure, add a coke',
      'yes if it is under 300',
      'ok actually wait',
    ]) {
      expect(readText(text).kind, text).toBe('unclear');
    }
  });

  it('does not mistake a longer sentence that starts with yes', () => {
    expect(readText('yes I ordered from there last week').kind).toBe('unclear');
  });

  it('only trusts button ids it minted', () => {
    expect(readButton(CONFIRM_BUTTON_ID).kind).toBe('affirmative');
    expect(readButton(REJECT_BUTTON_ID).kind).toBe('negative');
    expect(readButton('some_other_button').kind).toBe('unclear');
  });
});

describe('the confirm race', () => {
  /**
   * Two taps arriving together.
   *
   * WhatsApp redelivers, and a person double-taps a card. Before this, the gate
   * read the status, checked it was pending, and only then wrote confirmed —
   * check-then-act on the store. That is safe only while the store is
   * synchronous *and* there is one process, and neither is a property the
   * hosting guarantees.
   */
  it('mints one token however many confirms arrive', () => {
    const clock = 5_000;
    const gate = new ConfirmationGate({ now: () => clock });
    const proposal = gate.propose(
      createProposal({ addressId: 'addr_home', id: 'race1', actorId: USER, kind: 'food_order', summary: 's', cart: CART, now: clock }),
    );

    const first = gate.confirm(proposal.id, yes, USER);
    const second = gate.confirm(proposal.id, yes, USER);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe('already-confirmed');
  });

  it('refuses the loser through the atomic step, not the status read', () => {
    // A store that reports "pending" forever — exactly what a racing read looks
    // like. The only thing standing between that and two orders is
    // confirmPending returning undefined the second time.
    let claims = 0;
    const clock = 5_000;
    const proposal = createProposal({
      addressId: 'addr_home', id: 'race2', actorId: USER, kind: 'food_order',
      summary: 's', cart: CART, now: clock,
    });
    const alwaysPending: ProposalStore = {
      put: () => {},
      get: () => ({ ...proposal, status: 'pending' }),
      update: () => {},
      pending: () => [],
      confirmPending: () => (claims++ === 0 ? { ...proposal, status: 'confirmed' } : undefined),
    };

    const gate = new ConfirmationGate({ store: alwaysPending, now: () => clock });
    gate.propose(proposal);
    const first = gate.confirm(proposal.id, yes, USER);
    const second = gate.confirm(proposal.id, yes, USER);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    expect(claims).toBe(2);
  });
});
