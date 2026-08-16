import { describe, expect, it } from 'vitest';
import { describeCart, instamartCartToSnapshot } from '../src/cart.js';

/**
 * The Instamart cart, against a real populated one.
 *
 * There was no test here and no fixture of a cart with anything in it — the
 * recorded one was empty, so `items[]` never exercised a single field name.
 * The mapping was guessed (`name`, `lineTotal`), Instamart sends neither, and
 * every line rendered as its spinId at ₹0 while the total came out correct.
 *
 * That is the worst shape this bug could have taken: the card looked plausible
 * enough to tap, and the one number that was right is the one that made it
 * look fine.
 *
 * Payload below is trimmed from a live `get_cart` on 2026-08-16.
 */
const LIVE_CART = {
  selectedAddress: 'd1l27cgfop9jb6or1hag',
  cartTotalAmount: '₹265',
  items: [
    {
      spinId: 'I2U4JMYIWF',
      skuId: '8IRPNWSOJ3',
      productId: 'JC7T4JGX2H',
      itemName: 'SPT Frozen Mix Veg',
      itemVariant: '500 g',
      quantity: 1,
      isInStockAndAvailable: true,
      mrp: 120,
      discountedFinalPrice: 62,
    },
    {
      spinId: 'FG8WDTXSUN',
      itemName: 'Onion (Pyaaz)',
      itemVariant: '1 kg',
      quantity: 1,
      mrp: 58,
      discountedFinalPrice: 40,
    },
    {
      spinId: '2PR740CYJU',
      itemName: 'Knorr Dark Soya Sauce',
      itemVariant: '200 g',
      quantity: 1,
      mrp: 60,
      discountedFinalPrice: 45,
    },
  ],
};

describe('instamartCartToSnapshot', () => {
  it('names the items, rather than showing their ids', () => {
    const snapshot = instamartCartToSnapshot(LIVE_CART);
    expect(snapshot).toBeDefined();
    expect(snapshot?.lines.map((l) => l.name)).toEqual([
      'SPT Frozen Mix Veg (500 g)',
      'Onion (Pyaaz) (1 kg)',
      'Knorr Dark Soya Sauce (200 g)',
    ]);
  });

  it('prices every line, rather than showing ₹0', () => {
    const snapshot = instamartCartToSnapshot(LIVE_CART);
    expect(snapshot?.lines.map((l) => l.linePaise)).toEqual([6_200, 4_000, 4_500]);
  });

  it('takes the discounted price, not the MRP the household is not paying', () => {
    const snapshot = instamartCartToSnapshot(LIVE_CART);
    expect(snapshot?.lines[0]?.linePaise).toBe(6_200); // 62, not 120
  });

  it('multiplies by quantity, since the price sits beside an MRP', () => {
    const snapshot = instamartCartToSnapshot({
      items: [{ spinId: 'X', itemName: 'Curd', quantity: 3, mrp: 40, discountedFinalPrice: 30 }],
    });
    expect(snapshot?.lines[0]?.linePaise).toBe(9_000);
    expect(snapshot?.lines[0]?.quantity).toBe(3);
  });

  it('strips the rupee sign off the total', () => {
    // `cartTotalAmount` is a string *with the symbol in it* — "₹265".
    expect(instamartCartToSnapshot(LIVE_CART)?.totalPaise).toBe(26_500);
  });

  it('prefers the bill breakdown when there is one', () => {
    const withBill = { ...LIVE_CART, billBreakdown: { toPay: { label: 'To Pay', value: '299' } } };
    expect(instamartCartToSnapshot(withBill)?.totalPaise).toBe(29_900);
  });

  it('still reads a cart that omits the variant', () => {
    const snapshot = instamartCartToSnapshot({
      items: [{ spinId: 'Y', itemName: 'Garlic', quantity: 1, discountedFinalPrice: 57 }],
    });
    expect(snapshot?.lines[0]?.name).toBe('Garlic');
  });

  it('falls back to the id only when there is genuinely no name', () => {
    const snapshot = instamartCartToSnapshot({
      items: [{ spinId: 'Z9', quantity: 1, discountedFinalPrice: 10 }],
    });
    expect(snapshot?.lines[0]?.name).toBe('Z9');
  });

  it('treats an empty or absent cart as nothing to confirm', () => {
    expect(instamartCartToSnapshot({ cartAbsent: true, items: [] })).toBeUndefined();
    expect(instamartCartToSnapshot({ items: [] })).toBeUndefined();
    expect(instamartCartToSnapshot(undefined)).toBeUndefined();
  });

  it('renders a card a person can actually check', () => {
    const snapshot = instamartCartToSnapshot(LIVE_CART);
    const card = describeCart(snapshot!);
    expect(card).toContain('SPT Frozen Mix Veg (500 g)');
    expect(card).toContain('₹265');
    expect(card).not.toMatch(/I2U4JMYIWF|₹0\b/);
  });
});
