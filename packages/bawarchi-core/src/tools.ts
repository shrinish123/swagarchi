import { FOOD_TOOL_SCHEMAS, INSTAMART_TOOL_SCHEMAS } from '@bawarchi/swiggy-kit';
import type { SwiggyDomain, SwiggyToolSchema } from '@bawarchi/swiggy-kit';
import type { ToolSpec } from './provider/types.js';

/**
 * What the model is allowed to touch.
 *
 * The confirmation gate is only as strong as the narrowest path to a purchase,
 * so the model is never given one. It gets reads, it gets cart edits — which
 * cost nothing and are reversible — and it gets `propose_order`, which asks a
 * human. `place_food_order`, `checkout`, and the whole payment sequence are
 * owned by the executor and are absent from the model's world.
 *
 * Two independent things have to fail for that to break: a tool would have to
 * be added to an exposure list *and* survive `assertDispatchable`, which
 * checks the denylist at call time rather than trusting the list it was
 * handed. A prompt injection can talk the model into asking for
 * `place_food_order`; it cannot make that string dispatch.
 */

/** Separates domain from tool in the name the model sees. */
const NAMESPACE = '__';

/**
 * Tools that move money, or that drive the payment sequence.
 *
 * Unqualified, so `food__confirm_order` and `instamart__confirm_order` are
 * both caught once the namespace is stripped.
 *
 * The two payment *reads* are here for the same reason as the writes: they are
 * steps in a sequence `runPaymentFlow` owns end to end. A model interleaving
 * with a live poll is a model driving a payment.
 */
export const FORBIDDEN_TOOLS: ReadonlySet<string> = new Set([
  'place_food_order',
  'checkout',
  'book_table',
  'confirm_order',
  'get_payment_options',
  'check_payment_status',
  // Files a support ticket with Swiggy. Real outbound side effect; ours to send.
  'report_error',
]);

/** Pure reads. Safe in any order, any number of times. */
export const READ_TOOLS: Readonly<Record<SwiggyDomain, readonly string[]>> = {
  food: [
    'get_addresses',
    'search_restaurants',
    'get_restaurant_menu',
    'search_menu',
    'get_food_cart',
    'fetch_food_coupons',
    'get_food_orders',
    'get_food_order_details',
    'track_food_order',
  ],
  instamart: [
    'get_addresses',
    'search_products',
    'your_go_to_items',
    'get_cart',
    'get_orders',
    'track_order',
  ],
};

/**
 * Cart edits. Mutating, but nothing is charged and everything is undoable —
 * which is exactly why they sit on the model's side of the line.
 */
export const CART_TOOLS: Readonly<Record<SwiggyDomain, readonly string[]>> = {
  food: ['update_food_cart', 'flush_food_cart', 'apply_food_coupon'],
  instamart: ['update_cart', 'clear_cart'],
};

export const PROPOSE_TOOL_NAME = 'propose_order';
export const CHOICES_TOOL_NAME = 'ask_which';

export type ToolAccess = 'read' | 'cart';

export interface ExposedTool {
  /** The name the model calls, e.g. `food__get_food_cart`. */
  exposedName: string;
  domain: SwiggyDomain;
  /** Swiggy's own tool name. */
  tool: string;
  access: ToolAccess;
}

const SCHEMAS: Readonly<Record<SwiggyDomain, readonly SwiggyToolSchema[]>> = {
  food: FOOD_TOOL_SCHEMAS,
  instamart: INSTAMART_TOOL_SCHEMAS,
};

export function exposedNameFor(domain: SwiggyDomain, tool: string): string {
  return `${domain}${NAMESPACE}${tool}`;
}

/**
 * The gate's counterpart on the read path: nothing dispatches without passing
 * here, and this consults the denylist rather than the exposure list.
 */
export function assertDispatchable(tool: string): void {
  if (FORBIDDEN_TOOLS.has(tool)) {
    throw new ForbiddenToolError(tool);
  }
}

export class ForbiddenToolError extends Error {
  constructor(readonly tool: string) {
    super(
      `${tool} is not reachable from the model. Orders and payments run through ` +
        'the confirmation gate, never through a tool call.',
    );
    this.name = 'ForbiddenToolError';
  }
}

/**
 * A tool that runs here rather than at Swiggy.
 *
 * The pantry is the first of these: it is our own state, it costs nothing, and
 * it is not reachable through any Swiggy server. Local tools sit outside the
 * domain namespace entirely, which keeps `parseExposedName` and the denylist
 * meaning exactly what they meant before — a name with no `__` in it was never
 * dispatchable to Swiggy and still is not.
 */
export interface LocalTool {
  definition: ToolSpec;
  /** Returns the tool result text. Throwing is reported to the model as an error. */
  run(args: unknown): Promise<string> | string;
}

export interface ToolSurfaceOptions {
  /**
   * Which servers this run may touch. A tiffin trigger has no business
   * holding Instamart tools, and every unused schema is prompt weight.
   */
  domains?: readonly SwiggyDomain[];
  /** Tools served from our own state. See `LocalTool`. */
  localTools?: readonly LocalTool[];
}

export interface ToolSurface {
  /** Vendor-neutral. Each provider adapter maps these to its own wire shape. */
  definitions: ToolSpec[];
  resolve(exposedName: string): ExposedTool | undefined;
  /** A local tool by name, or undefined. Checked before Swiggy resolution. */
  resolveLocal(name: string): LocalTool | undefined;
  readonly domains: readonly SwiggyDomain[];
}

/**
 * The proposal tool.
 *
 * Note what it does *not* take: items, quantities, prices. The model names the
 * cart it means and writes the one-liner; Bawarchi reads the cart itself and
 * prices it. Consent has to be to what the server holds, not to what the model
 * believes it holds.
 */
/**
 * Asking the household to pick one of several things.
 *
 * WhatsApp has a list message: up to ten tappable rows, each with a title and a
 * second line, returning the row's id. Until this tool existed the model had no
 * way to reach it, so every choice arrived as numbered prose the household
 * answered by typing "1" — which we then had to interpret, and which loses the
 * price and the rating into a run-on sentence.
 *
 * Deliberately a *presentation* tool with no side effects. It does not read a
 * cart, touch Swiggy or spend anything; it renders a question and ends the
 * turn, exactly as `propose_order` does, because the next thing that happens
 * has to be a person choosing.
 */
export const CHOICES_TOOL: ToolSpec = {
  name: CHOICES_TOOL_NAME,
  description: [
    'Ask the user to pick one of several options, and end your turn.',
    '',
    'Use this whenever the next step is a choice — which restaurant, which dish,',
    'which address. It renders as a tappable list rather than numbered text, so',
    'the answer comes back unambiguously instead of as "1".',
    '',
    'Put what decides the choice in each `description`: the price, the rating,',
    'how long delivery takes. A list of ten identical titles is no better than',
    'the prose it replaced.',
    '',
    'Everything here must come from a tool result. Ten options maximum; if there',
    'are more, show the best ten and say so.',
    '',
    'Stop after calling this. The user has to answer before anything else happens.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'One line above the list, e.g. "Kaunsa order karun?"',
      },
      buttonText: {
        type: 'string',
        description: 'Label on the button that opens the list, e.g. "Dekhiye". Max 20 chars.',
      },
      options: {
        type: 'array',
        description: 'Up to ten choices, best first.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Your own id for this option; it comes back verbatim.' },
            title: { type: 'string', description: 'Short label, max 24 characters.' },
            description: {
              type: 'string',
              description: 'What decides it — price, rating, time. Max 72 characters.',
            },
          },
          required: ['id', 'title'],
          additionalProperties: false,
        },
      },
    },
    required: ['question', 'options'],
    additionalProperties: false,
  },
};

export const PROPOSE_TOOL: ToolSpec = {
  name: PROPOSE_TOOL_NAME,
  description: [
    "Ask the user to approve the order currently in their cart, and end your turn.",
    '',
    'Call this once the cart holds exactly what should be ordered. Bawarchi',
    'reads the cart, prices it, sends the user a confirmation card, and places',
    'the order only if they approve. You never place it.',
    '',
    'Because Bawarchi reads the cart itself, you do not pass items or prices',
    'here — get the cart right first, then call this to ask about it.',
    '',
    'Stop after calling this. The user has to answer before anything else',
    'happens.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      domain: {
        type: 'string',
        enum: ['food', 'instamart'],
        description: 'Which cart to propose: the restaurant order or the grocery order.',
      },
      addressId: {
        type: 'string',
        description: 'Delivery address id, from get_addresses. Never invent one.',
      },
      summary: {
        type: 'string',
        description:
          'One short line naming what is being ordered and where from, in the ' +
          "user's own terms. Bawarchi appends the itemised total, so leave prices out.",
      },
    },
    required: ['domain', 'addressId', 'summary'],
    additionalProperties: false,
  },
};

export function buildToolSurface(options: ToolSurfaceOptions = {}): ToolSurface {
  const domains = options.domains ?? (['food', 'instamart'] as const);
  const definitions: ToolSpec[] = [];
  const index = new Map<string, ExposedTool>();

  for (const domain of domains) {
    const catalogue = SCHEMAS[domain];
    for (const access of ['read', 'cart'] as const) {
      const names = access === 'read' ? READ_TOOLS[domain] : CART_TOOLS[domain];
      for (const tool of names) {
        // Belt and braces: an exposure list that ever names a forbidden tool
        // should fail loudly at construction, not quietly at dispatch.
        assertDispatchable(tool);

        const schema = catalogue.find((entry) => entry.name === tool);
        if (!schema) {
          throw new Error(
            `${domain}/${tool} is not in the captured live catalogue. ` +
              'Re-run `pnpm conformance:schemas` — the server may have dropped it.',
          );
        }

        const exposedName = exposedNameFor(domain, tool);
        definitions.push({
          name: exposedName,
          // Swiggy's own text, verbatim. It documents the real contract,
          // including the parts we would get wrong by paraphrasing.
          description: schema.description,
          inputSchema: schema.inputSchema,
        });
        index.set(exposedName, { exposedName, domain, tool, access });
      }
    }
  }

  const locals = new Map<string, LocalTool>();
  for (const local of options.localTools ?? []) {
    // A local tool must not be able to shadow a Swiggy one, or a rename on
    // either side silently reroutes calls.
    if (index.has(local.definition.name)) {
      throw new Error(`Local tool ${local.definition.name} collides with a Swiggy tool.`);
    }
    assertDispatchable(local.definition.name);
    locals.set(local.definition.name, local);
    definitions.push(local.definition);
  }

  // Presentation only — no cart, no Swiggy, no money — so every surface gets it.
  // A scheduled restock asking which brand is as reasonable as chat doing it.
  // Pushed *before* propose_order, which stays last so the cached prefix ends
  // where it always has.
  definitions.push(CHOICES_TOOL);
  definitions.push(PROPOSE_TOOL);

  // Note what is NOT here any more: the prompt-cache breakpoint. Tools render
  // first and never change between requests, so they are the natural cache
  // prefix — but how you mark one is a provider's business, so that moved into
  // the adapters. (Anthropic marks it explicitly; OpenAI caches long prefixes
  // on its own.)

  return {
    definitions,
    resolve: (exposedName) => index.get(exposedName),
    resolveLocal: (name) => locals.get(name),
    domains,
  };
}

/** Split `food__get_food_cart` back into its parts, without trusting either. */
export function parseExposedName(
  exposedName: string,
): { domain: string; tool: string } | undefined {
  const at = exposedName.indexOf(NAMESPACE);
  if (at <= 0) return undefined;
  const domain = exposedName.slice(0, at);
  const tool = exposedName.slice(at + NAMESPACE.length);
  if (tool.length === 0) return undefined;
  return { domain, tool };
}
