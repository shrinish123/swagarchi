import { formatPaise } from '../proposal.js';
import type { CartSnapshot, ProposedAction } from '../proposal.js';
import type { ExecutionOutcome } from '../executor.js';

/**
 * Every fixed string the product sends, in one place.
 *
 * Wording approved 2026-08-10. Changes go through product review; this file
 * is the whole review surface — nothing outside it puts words in the user's
 * chat. The agent's conversational replies are the model's own and are not
 * here.
 *
 * Tone rules the drafts follow: short lines, no exclamation marks, rupees as
 * ₹320, the exact order total always visible on the card, and no jargon —
 * "couldn't check" rather than "indeterminate".
 */
export const COPY = {
  /** Body of the confirmation card. The one message money depends on. */
  confirmCard(proposal: ProposedAction): string {
    const lines = proposal.cart.lines.map(
      (line) =>
        `• ${line.quantity > 1 ? `${line.quantity}× ` : ''}${line.name} — ${formatPaise(line.linePaise)}`,
    );
    return [proposal.summary, '', ...lines, '', `Total: ${formatPaise(proposal.cart.totalPaise)}`].join(
      '\n',
    );
  },

  confirmButton: 'Place order',
  rejectButton: 'Cancel',

  /** After a rejection. */
  rejected: 'Cancelled. The cart is still there if you change your mind.',

  /** Tapping yes on a card that has expired. */
  proposalExpired: 'That one expired — prices may have moved. Ask me again and I’ll redo it.',

  /** Second tap on an already-confirmed card. */
  alreadyConfirmed: 'Already on it — this order has been confirmed.',

  /** The cart changed between the card and the tap. */
  cartDrifted(cart: CartSnapshot | undefined): string {
    const total = cart ? ` It now comes to ${formatPaise(cart.totalPaise)}.` : '';
    return `Hold on — the cart changed after I sent that card.${total} Want me to send a fresh confirmation?`;
  },

  /** The payment page, the moment it exists. */
  paymentLink(bridgeUrl: string, minutes: number): string {
    return `Pay here to complete the order:\n${bridgeUrl}\nThe link is good for about ${minutes} minutes.`;
  },

  /** Terminal outcomes of an execution. */
  outcome(result: ExecutionOutcome): string {
    switch (result.status) {
      case 'ordered':
        return result.paid
          ? 'Paid and confirmed. I’ll keep an eye on the delivery.'
          : 'Order placed — pay the delivery partner in cash.';
      case 'payment-timeout':
        return 'The payment window closed while the payment was still pending. If the money left your account, the order will confirm on its own; otherwise nothing was charged.';
      case 'payment-failed':
        return 'The payment didn’t go through. Nothing to redo on the order — say "retry payment" and I’ll send a fresh link.';
      case 'refund-initiated':
        return 'That payment is being refunded — the order was not placed. The money will come back on its own.';
      case 'cart-changed':
        return 'Swiggy says the cart changed while paying, so the order was not placed. Ask me again and I’ll redo it.';
      case 'placed-payment-unknown':
        return 'The order went through, but I lost the payment link on the way. Open the Swiggy app to finish paying — do not order again, it’s already in.';
      case 'not-placed':
        return `Couldn’t place the order: ${result.reason}. Nothing was charged.`;
      case 'indeterminate':
        return 'I couldn’t confirm whether the order went through. Please check the Swiggy app before ordering again — I won’t retry on my own, and I’ve flagged it on my side.';
      case 'cart-drifted':
        return COPY.cartDrifted(undefined);
      case 'refused':
        return result.reason === 'token-expired'
          ? COPY.proposalExpired
          : 'That confirmation didn’t go through — ask me again and I’ll send a fresh card.';
    }
  },

  /** A stranger's tap on somebody else's card (group threads, later). */
  /**
   * The reply named a restaurant or price no tool returned, twice running.
   *
   * Says nothing about what it nearly said. Repeating the invented name to
   * apologise for it would put the invention in front of the household anyway,
   * which is the one thing this path exists to prevent.
   */
  ungrounded:
    'I couldn’t get that from Swiggy just now, and I’m not going to guess at ' +
    'names or prices. Ask me again in a moment and I’ll look it up properly.',

  /**
   * The end of an order, and deliberately not a placement.
   *
   * Bawarchi builds the basket; Swiggy takes the money. That split exists
   * because of what happened when it did not: `checkout` returned a
   * transport-level ok with no order behind it, and the household was told
   * "Order placed — pay the delivery partner in cash" for an order that did not
   * exist. Handing off removes the entire class — there is no payment to
   * misread, no confirm_order to miss, and no way to claim an order we did not
   * see, because we no longer claim to place one at all.
   *
   * It is also the better product. The household finishes in the app they
   * already trust with their card, sees Swiggy's own totals and slots, and
   * keeps every cancellation and refund path Swiggy gives them.
   */
  handoff(cart: CartSnapshot, where: 'instamart' | 'food', linked: boolean): string {
    const items = cart.lines.length;
    const shop = where === 'instamart' ? 'Instamart' : 'Swiggy';
    const total = Math.round(cart.totalPaise / 100);
    const head = `${items} item${items === 1 ? '' : 's'}, \u20b9${total} — the basket is ready in your ${shop}.`;
    const tail =
      'Prices and slots are confirmed there, and nothing is charged until you do.';

    // Without a link that is known to work, say where the basket is rather than
    // sending them somewhere. Swiggy answers these pages with an empty 202,
    // which a phone renders as "We are fixing a temporary glitch" — and a
    // button onto an error page is worse than no button.
    // Even with a link, say where to tap. The button opens the app on its home
    // screen — the deeper cart path lands in WhatsApp's in-app browser, which
    // has no session and renders an empty basket.
    return linked
      ? `${head}\n\nTap below to open ${shop}, then go to your Cart. ${tail}`
      : `${head}\n\nOpen the Swiggy app → ${shop} → Cart to check it over and place it. ${tail}`;
  },

  handoffButton: 'Open Swiggy app',

  wrongActor: 'Only the person who asked for this order can confirm it.',

  /**
   * An unhandled failure in the router. Says "nothing was ordered" because at
   * this point nothing has been: the executor's own failures are reported by
   * `outcome()` above, so anything reaching here failed before placement.
   */
  internalError: 'Something went wrong on my side — nothing was ordered. Try again in a minute.',

  /**
   * A trigger fired outside the 24-hour window, so all we may send is a
   * template asking them to reply. It must stand alone — they may read it
   * hours later — and it must not imply anything is in a cart, because
   * nothing is: the basket gets built when they answer.
   */
  triggerNudge(subject: string): string {
    return `Looks like you're low on ${subject}. Reply here and I'll put a basket together.`;
  },

  /** A trigger ran, found nothing worth proposing, and says so rather than going quiet. */
  triggerFoundNothing(subject: string): string {
    return `I had a look at ${subject} but couldn't put together anything worth sending. Ask me and we'll sort it.`;
  },
} as const;
