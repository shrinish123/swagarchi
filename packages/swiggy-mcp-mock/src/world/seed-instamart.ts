import type { Product } from '../types.js';

/**
 * Seeded Instamart catalogue. Every product carries `variations` with
 * SKU-level `spinId`s — you add a variation to the cart, never the parent
 * product, which is the single most common Instamart integration mistake.
 */

/** Production shows a normalised per-unit price, e.g. "6/100 ml". */
function unitPrice(quantityDescription: string, price: number): string {
  const match = /^([\d.]+)\s*(ml|l|g|kg|pieces?)/i.exec(quantityDescription);
  if (!match) return `${price}/unit`;
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  if (unit === 'ml' || unit === 'g') {
    return `${Math.round((price / amount) * 100)}/100 ${unit}`;
  }
  if (unit === 'l' || unit === 'kg') {
    return `${Math.round(price / amount)}/${unit}`;
  }
  return `${Math.round(price / amount)}/piece`;
}

function product(
  productId: string,
  name: string,
  brand: string,
  category: string,
  variations: Array<[spin: string, qty: string, price: number, mrp: number, stock: number]>,
): Product {
  return {
    productId,
    name,
    brand,
    category,
    available: variations.some(([, , , , stock]) => stock > 0),
    variations: variations.map(([spin, qty, price, mrp, stock]) => ({
      spinId: spin,
      skuId: spin.replace('spin_', 'sku_'),
      quantityDescription: qty,
      price,
      mrp,
      inStock: stock > 0,
      stockCount: stock,
      unitLevelPrice: unitPrice(qty, price),
    })),
  };
}

export const SEED_PRODUCTS: Product[] = [
  product('prod_milk', 'Toned Milk', 'Nandini', 'Dairy, Bread & Eggs', [
    ['spin_milk_500', '500 ml', 25, 26, 140],
    ['spin_milk_1l', '1 L', 49, 52, 80],
  ]),
  product('prod_curd', 'Curd', 'Nandini', 'Dairy, Bread & Eggs', [
    ['spin_curd_400', '400 g', 32, 35, 60],
    ['spin_curd_1kg', '1 kg', 78, 85, 22],
  ]),
  product('prod_eggs', 'Farm Eggs', 'Licious', 'Dairy, Bread & Eggs', [
    ['spin_eggs_6', '6 pieces', 62, 72, 45],
    ['spin_eggs_12', '12 pieces', 115, 132, 30],
  ]),
  product('prod_bread', 'Whole Wheat Bread', 'Modern', 'Dairy, Bread & Eggs', [
    ['spin_bread_400', '400 g', 45, 50, 38],
  ]),
  product('prod_banana', 'Robusta Banana', 'Fresho', 'Fruits & Vegetables', [
    ['spin_banana_6', '6 pieces', 44, 55, 90],
    ['spin_banana_12', '12 pieces', 82, 99, 40],
  ]),
  product('prod_tomato', 'Tomato Hybrid', 'Fresho', 'Fruits & Vegetables', [
    ['spin_tomato_500', '500 g', 28, 34, 120],
    ['spin_tomato_1kg', '1 kg', 52, 62, 70],
  ]),
  product('prod_onion', 'Onion', 'Fresho', 'Fruits & Vegetables', [
    ['spin_onion_1kg', '1 kg', 44, 52, 200],
  ]),
  product('prod_atta', 'Chakki Fresh Atta', 'Aashirvaad', 'Atta, Rice & Dal', [
    ['spin_atta_5kg', '5 kg', 285, 320, 25],
    ['spin_atta_10kg', '10 kg', 545, 620, 9],
  ]),
  product('prod_rice', 'Sona Masoori Rice', 'India Gate', 'Atta, Rice & Dal', [
    ['spin_rice_5kg', '5 kg', 410, 470, 18],
  ]),
  product('prod_toordal', 'Toor Dal', 'Tata Sampann', 'Atta, Rice & Dal', [
    ['spin_toordal_1kg', '1 kg', 189, 210, 34],
  ]),
  product('prod_oil', 'Sunflower Oil', 'Fortune', 'Oils & Masalas', [
    ['spin_oil_1l', '1 L', 148, 165, 52],
  ]),
  product('prod_salt', 'Iodised Salt', 'Tata', 'Oils & Masalas', [
    ['spin_salt_1kg', '1 kg', 28, 30, 88],
  ]),
  product('prod_coffee', 'Filter Coffee Powder', 'Cothas', 'Tea & Coffee', [
    ['spin_coffee_500', '500 g', 265, 290, 21],
  ]),
  product('prod_tea', 'Premium Tea', 'Red Label', 'Tea & Coffee', [
    ['spin_tea_500', '500 g', 265, 295, 40],
  ]),
  product('prod_paneer', 'Fresh Paneer', 'Milky Mist', 'Dairy, Bread & Eggs', [
    ['spin_paneer_200', '200 g', 99, 110, 26],
    // Seeded out of stock — the substitution path needs no fault injection.
    ['spin_paneer_500', '500 g', 235, 260, 0],
  ]),
  product('prod_maggi', 'Masala Noodles', 'Maggi', 'Snacks & Instant Food', [
    ['spin_maggi_4pack', '4 x 70 g', 56, 60, 150],
    ['spin_maggi_12pack', '12 x 70 g', 162, 180, 44],
  ]),
  product('prod_biscuit', 'Good Day Cashew', 'Britannia', 'Snacks & Instant Food', [
    ['spin_biscuit_200', '200 g', 50, 55, 95],
  ]),
  product('prod_ghee', 'Cow Ghee', 'Amul', 'Dairy, Bread & Eggs', [
    ['spin_ghee_500', '500 ml', 335, 370, 30],
  ]),
  product('prod_detergent', 'Matic Front Load Detergent', 'Surf Excel', 'Cleaning Essentials', [
    ['spin_detergent_2kg', '2 kg', 545, 620, 15],
  ]),
  product('prod_dishwash', 'Dishwash Gel Lemon', 'Vim', 'Cleaning Essentials', [
    ['spin_dishwash_750', '750 ml', 189, 215, 42],
  ]),
];

/**
 * The user's "Your Go To Items" — frequently reordered SKUs. One call here
 * replaces 3-5 searches for a returning user, which is what the rate-limit
 * guidance asks agents to do.
 */
export const SEED_GO_TO_SPIN_IDS: string[] = [
  'spin_milk_1l',
  'spin_eggs_12',
  'spin_banana_6',
  'spin_curd_400',
  'spin_bread_400',
  'spin_tomato_500',
  'spin_coffee_500',
  'spin_atta_5kg',
];

/** Gated behind account whitelisting, exactly like the real coupon tools. */
export const SEED_IM_COUPONS = [
  {
    code: 'INSTA50',
    title: '₹50 off above ₹499',
    description: 'On your grocery order',
    minCartValue: 499,
    discount: 50,
  },
  {
    code: 'FREEDEL',
    title: 'Free delivery',
    description: 'Waives the delivery fee',
    minCartValue: 199,
    discount: 25,
  },
];
