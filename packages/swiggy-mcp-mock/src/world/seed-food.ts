import type { Addon, FoodCoupon, MenuItem, Restaurant, RestaurantMenu } from '../types.js';

/**
 * Seeded Food catalogue. Deliberately mixed: some items use the legacy
 * `variations` format and some use `variantsV2`, because the docs are explicit
 * that an item has one or the other and a client must branch on which.
 */

export const SEED_RESTAURANTS: Restaurant[] = [
  {
    id: 'rest_42',
    name: 'Meghana Foods',
    cuisines: ['Biryani', 'Andhra', 'North Indian'],
    rating: 4.4,
    ratingCount: 128_400,
    costForTwo: 500,
    availabilityStatus: 'OPEN',
    distanceKm: 1.8,
    deliveryTimeMins: 32,
    area: 'Koramangala',
    isVeg: false,
    minItemPrice: 129,
    offer: '50% OFF UPTO ₹100',
  },
  {
    id: 'rest_77',
    name: 'Nagarjuna',
    cuisines: ['Andhra', 'Biryani', 'South Indian'],
    rating: 4.3,
    ratingCount: 41_900,
    costForTwo: 700,
    availabilityStatus: 'OPEN',
    distanceKm: 3.4,
    deliveryTimeMins: 41,
    area: 'Residency Road',
    isVeg: false,
    minItemPrice: 180,
    offer: '₹125 OFF ABOVE ₹499',
  },
  {
    id: 'rest_11',
    name: 'Brahmin’s Coffee Bar',
    cuisines: ['South Indian', 'Breakfast'],
    rating: 4.7,
    ratingCount: 22_100,
    costForTwo: 150,
    availabilityStatus: 'OPEN',
    distanceKm: 5.1,
    deliveryTimeMins: 38,
    area: 'Basavanagudi',
    isVeg: true,
    minItemPrice: 45,
    offer: 'FREE DELIVERY',
  },
  {
    id: 'rest_23',
    name: 'Punjab Grill',
    cuisines: ['North Indian', 'Mughlai'],
    rating: 4.2,
    ratingCount: 9_800,
    costForTwo: 1200,
    availabilityStatus: 'OPEN',
    distanceKm: 6.9,
    deliveryTimeMins: 48,
    area: 'Indiranagar',
    isVeg: false,
    minItemPrice: 245,
    offer: '20% OFF UPTO ₹50',
  },
  {
    id: 'rest_58',
    name: 'Vidyarthi Bhavan',
    cuisines: ['South Indian', 'Breakfast'],
    rating: 4.6,
    ratingCount: 31_200,
    // Seeded CLOSED so "only recommend OPEN restaurants" is testable without faults.
    availabilityStatus: 'CLOSED',
    costForTwo: 200,
    distanceKm: 5.6,
    deliveryTimeMins: 40,
    area: 'Gandhi Bazaar',
    isVeg: true,
    minItemPrice: 60,
    offer: '60% OFF UPTO ₹120',
  },
  {
    id: 'rest_91',
    name: 'Truffles',
    cuisines: ['American', 'Burgers', 'Continental'],
    rating: 4.5,
    ratingCount: 87_300,
    costForTwo: 800,
    availabilityStatus: 'OPEN',
    distanceKm: 2.2,
    deliveryTimeMins: 35,
    area: 'Koramangala',
    isVeg: false,
    minItemPrice: 180,
    offer: 'BUY 1 GET 1 FREE',
  },
  {
    id: 'rest_64',
    name: 'Adyar Ananda Bhavan',
    cuisines: ['South Indian', 'Sweets', 'Chaat'],
    rating: 4.1,
    ratingCount: 15_600,
    costForTwo: 300,
    availabilityStatus: 'UNAVAILABLE',
    distanceKm: 8.2,
    deliveryTimeMins: 55,
    area: 'Jayanagar',
    isVeg: true,
    minItemPrice: 70,
    offer: '30% OFF UPTO ₹75',
  },
];

const RAITA_ADDON: Addon = {
  groupId: 'ag_sides',
  groupName: 'Add Sides',
  choices: [
    { id: 'ac_raita', name: 'Extra Raita', price: 40, inStock: true },
    { id: 'ac_salan', name: 'Mirchi Ka Salan', price: 50, inStock: true },
    { id: 'ac_gulab', name: 'Gulab Jamun (2 pcs)', price: 70, inStock: true },
  ],
};

/**
 * An addon group gated on variant selection — the reason `valid_addons` exists
 * on the cart response. Only the family pack gets the bulk gravy.
 */
const FAMILY_ONLY_ADDON: Addon = {
  groupId: 'ag_bulk',
  groupName: 'Family Extras',
  choices: [{ id: 'ac_extra_gravy', name: 'Extra Gravy (500 ml)', price: 90, inStock: true }],
  onlyForVariationIds: ['var_family'],
};

function menuItem(item: MenuItem): MenuItem {
  return item;
}

const MEGHANA_ITEMS: MenuItem[] = [
  menuItem({
    id: 'item_101',
    name: 'Chicken Biryani',
    description: 'Signature Andhra-style dum biryani with boneless chicken and house raita.',
    price: 349,
    isVeg: false,
    category: 'Biryani',
    rating: 4.5,
    hasVariants: true,
    hasAddons: true,
    // Legacy format.
    variations: [
      {
        groupId: 'vg_size',
        name: 'Portion',
        variations: [
          { id: 'var_single', name: 'Single', price: 0, default: true, inStock: true },
          { id: 'var_family', name: 'Family Pack', price: 320, default: false, inStock: true },
        ],
      },
    ],
    addons: [RAITA_ADDON, FAMILY_ONLY_ADDON],
    inStock: true,
  }),
  menuItem({
    id: 'item_102',
    name: 'Mutton Biryani',
    description: 'Slow-cooked mutton, long-grain basmati, bone-in.',
    price: 449,
    isVeg: false,
    category: 'Biryani',
    rating: 4.4,
    hasVariants: true,
    hasAddons: true,
    // v2 format on a biryani, so a scoped search_menu surfaces this branch.
    variantsV2: [
      {
        groupId: 'vg2_portion',
        name: 'Portion',
        variations: [
          { id: 'v2_half', name: 'Half (500g)', price: 0, isDefault: 1, inStock: true },
          { id: 'v2_full', name: 'Full (1kg)', price: 380, isDefault: 0, inStock: true },
        ],
      },
    ],
    addons: [RAITA_ADDON],
    inStock: true,
  }),
  menuItem({
    id: 'item_103',
    name: 'Paneer Butter Masala',
    description: 'Cottage cheese in a tomato-cashew gravy.',
    price: 289,
    isVeg: true,
    category: 'North Indian',
    rating: 4.2,
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_104',
    name: 'Chicken 65',
    description: 'Deep-fried, curry-leaf tempered, Andhra hot.',
    price: 279,
    isVeg: false,
    category: 'Starters',
    rating: 4.3,
    hasVariants: true,
    hasAddons: false,
    // v2 format — note `isDefault` is 0/1 here, not a boolean.
    variantsV2: [
      {
        groupId: 'vg2_spice',
        name: 'Spice Level',
        variations: [
          { id: 'v2_medium', name: 'Medium', price: 0, isDefault: 1, inStock: true },
          { id: 'v2_hot', name: 'Andhra Hot', price: 0, isDefault: 0, inStock: true },
        ],
      },
    ],
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_105',
    name: 'Butter Naan',
    description: 'Tandoor-baked, brushed with white butter.',
    price: 65,
    isVeg: true,
    category: 'Breads',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_106',
    name: 'Apollo Fish',
    description: 'Boneless basa tossed with green chilli and curry leaf.',
    price: 329,
    isVeg: false,
    category: 'Starters',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    // Seeded out of stock so the unavailable-item path needs no fault injection.
    inStock: false,
  }),
  menuItem({
    id: 'item_107',
    name: 'Curd Rice',
    description: 'Tempered with mustard, ginger and pomegranate.',
    price: 129,
    isVeg: true,
    category: 'Rice',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
];

const BRAHMINS_ITEMS: MenuItem[] = [
  menuItem({
    id: 'item_201',
    name: 'Idli (2 pcs)',
    description: 'Steamed, with the legendary coconut chutney.',
    price: 45,
    isVeg: true,
    category: 'Breakfast',
    rating: 4.8,
    hasVariants: false,
    hasAddons: true,
    addons: [
      {
        groupId: 'ag_chutney',
        groupName: 'Extras',
        choices: [
          { id: 'ac_chutney', name: 'Extra Chutney', price: 20, inStock: true },
          { id: 'ac_ghee', name: 'Ghee Drizzle', price: 15, inStock: true },
        ],
      },
    ],
    inStock: true,
  }),
  menuItem({
    id: 'item_202',
    name: 'Khara Bath',
    description: 'Semolina upma, Bengaluru style.',
    price: 55,
    isVeg: true,
    category: 'Breakfast',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_203',
    name: 'Filter Coffee',
    description: 'Degree coffee, strong, in a tumbler-dabara.',
    price: 30,
    isVeg: true,
    category: 'Beverages',
    hasVariants: true,
    hasAddons: false,
    variantsV2: [
      {
        groupId: 'vg2_sugar',
        name: 'Sugar',
        variations: [
          { id: 'v2_regular', name: 'Regular', price: 0, isDefault: 1, inStock: true },
          { id: 'v2_less', name: 'Less Sugar', price: 0, isDefault: 0, inStock: true },
        ],
      },
    ],
    addons: [],
    inStock: true,
  }),
];

const PUNJAB_GRILL_ITEMS: MenuItem[] = [
  menuItem({
    id: 'item_301',
    name: 'Butter Chicken',
    description: 'Tandoori chicken in a slow-simmered makhani gravy.',
    price: 545,
    isVeg: false,
    category: 'Main Course',
    rating: 4.4,
    hasVariants: false,
    hasAddons: true,
    addons: [
      {
        groupId: 'ag_bread',
        groupName: 'Add Bread',
        choices: [
          { id: 'ac_naan', name: 'Butter Naan', price: 90, inStock: true },
          { id: 'ac_roti', name: 'Tandoori Roti', price: 60, inStock: true },
        ],
      },
    ],
    inStock: true,
  }),
  menuItem({
    id: 'item_302',
    name: 'Dal Makhani',
    description: 'Black lentils, 12 hours on the flame.',
    price: 425,
    isVeg: true,
    category: 'Main Course',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_303',
    name: 'Paneer Tikka',
    description: 'Char-grilled, ajwain-marinated.',
    price: 445,
    isVeg: true,
    category: 'Starters',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
];

const TRUFFLES_ITEMS: MenuItem[] = [
  menuItem({
    id: 'item_401',
    name: 'Ossoro Chicken Burger',
    description: 'Grilled patty, cheddar, jalapeño mayo.',
    price: 329,
    isVeg: false,
    category: 'Burgers',
    rating: 4.6,
    hasVariants: true,
    hasAddons: true,
    variations: [
      {
        groupId: 'vg_patty',
        name: 'Patty',
        variations: [
          { id: 'var_single_patty', name: 'Single', price: 0, default: true, inStock: true },
          { id: 'var_double_patty', name: 'Double', price: 140, default: false, inStock: true },
        ],
      },
    ],
    addons: [
      {
        groupId: 'ag_fries',
        groupName: 'Make it a Combo',
        choices: [
          { id: 'ac_fries', name: 'Peri Peri Fries', price: 149, inStock: true },
          { id: 'ac_coke', name: 'Coke (300 ml)', price: 60, inStock: true },
        ],
      },
    ],
    inStock: true,
  }),
  menuItem({
    id: 'item_402',
    name: 'Pepper Chicken Pasta',
    description: 'Penne in a black-pepper cream sauce.',
    price: 385,
    isVeg: false,
    category: 'Pasta',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
];

const NAGARJUNA_ITEMS: MenuItem[] = [
  menuItem({
    id: 'item_501',
    name: 'Andhra Meals (Non-Veg)',
    description: 'Unlimited rice, three curries, rasam, curd, plus chicken fry.',
    price: 420,
    isVeg: false,
    category: 'Thali',
    rating: 4.5,
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_502',
    name: 'Veg Meals',
    description: 'Unlimited rice with seasonal Andhra curries.',
    price: 300,
    isVeg: true,
    category: 'Thali',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
  menuItem({
    id: 'item_503',
    name: 'Chicken Biryani',
    description: 'Nagarjuna-style, served with brinjal curry.',
    price: 380,
    isVeg: false,
    category: 'Biryani',
    hasVariants: false,
    hasAddons: false,
    addons: [],
    inStock: true,
  }),
];

function buildMenu(restaurantId: string, items: MenuItem[]): RestaurantMenu {
  const byCategory = new Map<string, string[]>();
  for (const item of items) {
    const list = byCategory.get(item.category) ?? [];
    list.push(item.id);
    byCategory.set(item.category, list);
  }
  return {
    restaurantId,
    categories: [...byCategory.entries()].map(([name, itemIds]) => ({ name, itemIds })),
    items: Object.fromEntries(items.map((i) => [i.id, i])),
  };
}

export const SEED_MENUS: Record<string, RestaurantMenu> = {
  rest_42: buildMenu('rest_42', MEGHANA_ITEMS),
  rest_11: buildMenu('rest_11', BRAHMINS_ITEMS),
  rest_23: buildMenu('rest_23', PUNJAB_GRILL_ITEMS),
  rest_91: buildMenu('rest_91', TRUFFLES_ITEMS),
  rest_77: buildMenu('rest_77', NAGARJUNA_ITEMS),
  rest_58: buildMenu('rest_58', [
    menuItem({
      id: 'item_601',
      name: 'Masale Dose',
      description: 'The one people queue for.',
      price: 70,
      isVeg: true,
      category: 'Breakfast',
      hasVariants: false,
      hasAddons: false,
      addons: [],
      inStock: true,
    }),
  ]),
  rest_64: buildMenu('rest_64', [
    menuItem({
      id: 'item_701',
      name: 'Mysore Pak',
      description: 'Ghee-heavy, crumbly.',
      price: 320,
      isVeg: true,
      category: 'Sweets',
      hasVariants: false,
      hasAddons: false,
      addons: [],
      inStock: true,
    }),
  ]),
};

export const SEED_FOOD_COUPONS: FoodCoupon[] = [
  {
    code: 'TRYNEW',
    title: '60% off up to ₹120',
    description: 'On your first order from this restaurant',
    minCartValue: 199,
    discountPct: 60,
    maxDiscount: 120,
    requiresOnlinePayment: false,
  },
  {
    code: 'SWIGGYIT',
    title: '₹75 off above ₹349',
    description: 'Flat discount, no payment restrictions',
    minCartValue: 349,
    discountPct: 0,
    maxDiscount: 75,
    requiresOnlinePayment: false,
  },
  {
    code: 'UPIFIRST',
    title: '20% off up to ₹150',
    description: 'Pay online with UPI to unlock',
    minCartValue: 299,
    discountPct: 20,
    maxDiscount: 150,
    // The COD-path trap the order-food recipe warns about.
    requiresOnlinePayment: true,
  },
];
