import { createHash } from 'node:crypto';

/**
 * The one shape every trigger produces.
 *
 * Pantry levels, a clock, a pasted recipe link, a group thread — they are
 * different sensors, but they all end in the same object: here is what I want
 * to do, here is what it costs, allow it or don't. Keeping this single shape is
 * what lets one confirmation gate cover every feature rather than each one
 * inventing its own "are you sure".
 */

export type ProposalKind =
  | 'food_order'
  | 'instamart_order'
  | 'scheduled_food_order'
  | 'group_food_order';

export type ProposalStatus =
  | 'pending'
  | 'confirmed'
  | 'executed'
  | 'rejected'
  | 'expired'
  /** Confirmed, but the cart moved before execution. Needs a fresh yes. */
  | 'stale';

/**
 * A snapshot of everything about the cart that must not change between "may
 * I?" and "doing it". Deliberately narrow: this is what gets hashed, and a
 * hash over incidental fields would make the gate fire on noise.
 */
export interface CartSnapshot {
  /** Food only. Cart binds to one restaurant; a switch silently flushes it. */
  restaurantId?: string | undefined;
  /** Instamart only. Cart binds to an address. */
  addressId?: string | undefined;
  lines: CartLineSnapshot[];
  /** Total in paise. Integer money — floats do not belong in a payment path. */
  totalPaise: number;
}

export interface CartLineSnapshot {
  /** `menu_item_id` for Food, `spinId` for Instamart. */
  id: string;
  name: string;
  quantity: number;
  /** Per-line total in paise. */
  linePaise: number;
  /** Variant and addon ids, so a swap of either invalidates the confirmation. */
  options?: string[] | undefined;
}

export interface ProposedAction {
  id: string;
  /**
   * Who this was shown to, and therefore who may confirm it. A phone number,
   * or whatever the surface uses as an identity.
   *
   * Single-user chat makes this look redundant. It is not: group ordering (T11)
   * puts several people in one thread, and without an actor binding any member
   * could confirm someone else's proposal — including one that spends the
   * proposer's money.
   */
  actorId: string;
  kind: ProposalKind;
  /** Exactly what the user was shown. Kept so the audit trail is honest. */
  summary: string;
  /**
   * Where this order delivers. Part of the proposal, not looked up again at
   * execution — the address the user approved on the card is the address the
   * order goes to, even if their default changed in between.
   */
  addressId: string;
  cart: CartSnapshot;
  /** The hash the confirmation binds to. */
  cartHash: string;
  createdAt: number;
  /**
   * A proposal goes stale on its own. A "yes" to a tiffin suggestion from
   * three hours ago is not consent to order lunch now — the restaurant may
   * have closed and prices may have moved.
   */
  expiresAt: number;
  status: ProposalStatus;
}

/** Proactive proposals are short-lived; the world moves while nobody replies. */
export const DEFAULT_PROPOSAL_TTL_MS = 15 * 60 * 1000;

/**
 * Stable hash of a cart snapshot.
 *
 * Lines are sorted and options are sorted within each line, so two carts that
 * differ only in ordering hash the same — otherwise the gate would demand
 * re-confirmation every time Swiggy returned items in a different order, and a
 * gate that cries wolf gets routed around.
 */
export function hashCart(cart: CartSnapshot): string {
  const canonical = {
    restaurantId: cart.restaurantId ?? null,
    addressId: cart.addressId ?? null,
    totalPaise: cart.totalPaise,
    lines: [...cart.lines]
      .map((line) => ({
        id: line.id,
        quantity: line.quantity,
        linePaise: line.linePaise,
        options: [...(line.options ?? [])].sort(),
      }))
      // Sort by the full identity, so two lines of the same item with
      // different options keep a deterministic order.
      .sort((a, b) =>
        `${a.id}|${a.options.join(',')}`.localeCompare(`${b.id}|${b.options.join(',')}`),
      ),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32);
}

export interface CreateProposalArgs {
  id: string;
  actorId: string;
  kind: ProposalKind;
  summary: string;
  addressId: string;
  cart: CartSnapshot;
  now: number;
  ttlMs?: number;
}

export function createProposal(args: CreateProposalArgs): ProposedAction {
  return {
    id: args.id,
    actorId: args.actorId,
    kind: args.kind,
    summary: args.summary,
    addressId: args.addressId,
    cart: args.cart,
    cartHash: hashCart(args.cart),
    createdAt: args.now,
    expiresAt: args.now + (args.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS),
    status: 'pending',
  };
}

export function isExpired(proposal: ProposedAction, now: number): boolean {
  return now >= proposal.expiresAt;
}

/** Rupees for display. Money is stored and compared in paise. */
export function formatPaise(paise: number): string {
  return `₹${(paise / 100).toFixed(2).replace(/\.00$/, '')}`;
}
