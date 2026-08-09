/**
 * A runnable tour of the mock. Two acts:
 *
 *   1. The happy path — order biryani end to end, so you can see the tool
 *      sequence a real agent will follow.
 *   2. The trap — the same order, but placement 5xxs *after* committing.
 *      A naive client and a correct client run side by side; one of them
 *      orders dinner twice.
 *
 *   pnpm --filter @bawarchi/swiggy-mcp-mock demo
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMock } from '../src/index.js';
import type { MockDomain, MockSwiggy } from '../src/index.js';

interface Reading {
  success: boolean;
  data: unknown;
  message: string;
}

// ─── tiny console helpers ───────────────────────────────────────────────────

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

const log = (s = ''): void => {
  process.stdout.write(`${s}\n`);
};

function heading(title: string): void {
  log();
  log(c.bold(`━━━ ${title} ${'━'.repeat(Math.max(0, 66 - title.length))}`));
  log();
}

// ─── client plumbing ────────────────────────────────────────────────────────

interface Session {
  mock: MockSwiggy;
  call: (tool: string, args?: Record<string, unknown>) => Promise<Reading>;
  close: () => Promise<void>;
}

async function connect(domain: MockDomain, mock: MockSwiggy): Promise<Session> {
  const server = mock.server(domain);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'demo', version: '0.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  /**
   * Reading a response takes three steps, because production uses two delivery
   * modes — sometimes within one server. Calling JSON.parse on the text block
   * is what broke our first live conformance run.
   */
  const call = async (
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<Reading> => {
    const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
    const first = result.content?.[0];
    const text = first && first.type === 'text' ? first.text : '';

    if (result.isError === true) {
      // A DOMAIN failure reached the tool and left a payload slot behind —
      // `structuredContent: {}` or a JSON envelope. A TRANSPORT fault has
      // neither. Only the latter is exceptional; the rest is just "no".
      const hasPayloadSlot =
        result.structuredContent !== undefined || text.trimStart().startsWith('{');
      if (!hasPayloadSlot) throw new Error(text);
      // First line is the message; the rest is Report ID boilerplate.
      return { success: false, data: undefined, message: text.split('\n')[0] ?? text };
    }

    // 1. structuredContent wins, unwrapped.
    if (result.structuredContent !== undefined) {
      return { success: true, data: result.structuredContent, message: text };
    }
    // 2. a JSON text block carries the documented envelope.
    try {
      const envelope = JSON.parse(text) as {
        success?: boolean;
        data?: unknown;
        message?: string;
        error?: { message?: string };
      };
      if (typeof envelope === 'object' && envelope !== null && 'success' in envelope) {
        return {
          success: envelope.success === true,
          data: envelope.data,
          message: envelope.message ?? envelope.error?.message ?? '',
        };
      }
    } catch {
      /* prose */
    }
    // 3. prose only — a domain failure.
    return { success: false, data: undefined, message: text };
  };

  return {
    mock,
    call,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Print the call, then the one-line gist of what came back. */
async function step(
  session: Session,
  tool: string,
  args: Record<string, unknown>,
  gist: (data: never) => string,
): Promise<Record<string, unknown>> {
  const query = typeof args['query'] === 'string' ? args['query'] : undefined;
  log(`  ${c.cyan('→')} ${c.bold(tool)}${query ? c.dim(` "${query}"`) : ''}`);
  const reading = await session.call(tool, args);
  if (!reading.success) {
    log(`    ${c.red('✗')} ${reading.message}`);
    return {};
  }
  const data = reading.data as Record<string, unknown>;
  log(`    ${c.green('✓')} ${gist(data as never)}`);
  return data;
}

const HOME = 'addr_01HXYZHOME';

// ─── Act 1 — the happy path ─────────────────────────────────────────────────

async function happyPath(): Promise<void> {
  heading('ACT 1 — Order biryani, end to end');
  log(c.dim('  The exact tool sequence Bawarchi will drive. Nothing is faulted here.'));
  log();

  const session = await connect('food', createMock({ seed: 'demo' }));

  await step(session, 'get_addresses', {}, (d: { addresses: Array<{ addressTag: string }> }) =>
    `${d.addresses.length} saved — ${d.addresses.map((a) => a.addressTag).join(', ')}`,
  );

  await step(
    session,
    'search_restaurants',
    { addressId: HOME, query: 'biryani' },
    (d: { restaurants: Array<{ name: string; availabilityStatus: string; distanceKm: number }> }) =>
      d.restaurants
        .map(
          (r) =>
            `${r.name} (${r.distanceKm}km, ${r.availabilityStatus === 'OPEN' ? 'open' : c.yellow(r.availabilityStatus)})`,
        )
        .join(', '),
  );

  log(c.dim('      ↑ note the CLOSED one — the docs insist agents filter on availabilityStatus'));

  await step(
    session,
    'search_menu',
    { addressId: HOME, query: 'chicken biryani', restaurantIdOfAddedItem: 'rest_42' },
    (d: { items: Array<{ name: string; price: number }> }) =>
      d.items.map((i) => `${i.name} ₹${i.price}`).join(', '),
  );

  await step(
    session,
    'update_food_cart',
    {
      restaurantId: 'rest_42',
      addressId: HOME,
      cartItems: [
        { menu_item_id: 'item_101', quantity: 1, variants: [{ variation_id: 'var_family' }], addons: [{ choice_id: 'ac_raita' }] },
      ],
    },
    (d: { total: number; items: Array<{ name: string; valid_addons: string[] }> }) =>
      `${d.items[0]?.name} (family pack + raita) → ₹${d.total}`,
  );

  log(
    c.dim(
      `      ↑ valid_addons now includes the family-only gravy; on a single portion it would not`,
    ),
  );

  await step(
    session,
    'fetch_food_coupons',
    // Both required on the live schema, though the reference page lists none.
    { addressId: HOME, restaurantId: 'rest_42' },
    (d: { coupons?: Array<{ code: string; requiresOnlinePayment: boolean }> }) =>
      (d.coupons ?? [])
        .map((x) => `${x.code}${x.requiresOnlinePayment ? c.yellow(' (online-pay only)') : ''}`)
        .join(', '),
  );

  await step(
    session,
    'apply_food_coupon',
    // `couponCode`, not `code` — the reference page has it wrong.
    { couponCode: 'SWIGGYIT', addressId: HOME },
    (d: { discount: number; total: number }) => `saved ₹${d.discount}, now ₹${d.total}`,
  );

  const cart = await step(
    session,
    'get_food_cart',
    { addressId: HOME },
    (d: { total: number }) => `confirmed total ₹${d.total}`,
  );

  log();
  log(
    `  ${c.yellow('⏸')}  ${c.bold('This is where Bawarchi stops and asks the human.')} ` +
      c.dim(`"Chicken Biryani, family pack. ₹${String(cart['total'])}. Place now?"`),
  );
  log(c.dim('     No order is ever placed without an explicit yes — enforced in code, not prompt.'));
  log();

  const order = await step(
    session,
    'place_food_order',
    { addressId: HOME, paymentMethod: 'Cash' },
    (d: { orderId: string; estimatedDelivery: string }) =>
      `order ${d.orderId} placed, ETA ${d.estimatedDelivery}`,
  );

  await step(
    session,
    'track_food_order',
    { orderId: order['orderId'] },
    (d: { stage: string; etaMins: number }) => `${d.stage}, ${d.etaMins} min away`,
  );

  await session.close();
}

// ─── Act 2 — the trap ───────────────────────────────────────────────────────

/** Build the cart. An agent re-running its plan will do this again. */
async function buildCart(session: Session): Promise<void> {
  await session.call('update_food_cart', {
    restaurantId: 'rest_42',
    addressId: HOME,
    cartItems: [{ menu_item_id: 'item_101', quantity: 1 }],
  });
}

/**
 * The realistic failure for an LLM agent: the order step throws, so the agent
 * re-runs its plan from the top — rebuild the cart, place again. It never asks
 * whether the first attempt actually landed.
 */
async function naiveAgent(session: Session): Promise<number> {
  await buildCart(session);
  try {
    await session.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });
    log(`    ${c.green('placed')}`);
  } catch {
    log(`    ${c.red('503')} → ${c.red('"that failed, let me start over"')}`);
    await buildCart(session);
    log(c.dim('    rebuilt the cart…'));
    await session.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });
    log(`    ${c.red('placed again')}`);
  }
  const orders = await session.call('get_food_orders', { addressId: HOME });
  return orders.success ? (orders.data as { orders: unknown[] }).orders.length : -1;
}

/** What the docs tell you to do: ask what actually happened, then decide. */
async function correctAgent(session: Session): Promise<number> {
  await buildCart(session);
  try {
    await session.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });
    log(`    ${c.green('placed')}`);
  } catch {
    log(`    ${c.red('503')} → ${c.cyan('check get_food_orders before doing anything')}`);
    const check = await session.call('get_food_orders', { addressId: HOME });
    const landed = check.success && (check.data as { orders: unknown[] }).orders.length > 0;
    if (landed) {
      log(`      ${c.green('→ it DID land. Treat the failure as success. Stop.')}`);
    } else {
      log(c.dim('      → nothing landed, safe to rebuild and retry'));
      await buildCart(session);
      await session.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });
    }
  }
  const orders = await session.call('get_food_orders', { addressId: HOME });
  return orders.success ? (orders.data as { orders: unknown[] }).orders.length : -1;
}

async function theTrap(): Promise<void> {
  heading('ACT 2 — The trap this package exists for');
  log(c.dim('  place_food_order returns 503 — but the order already committed server-side.'));
  log(c.dim('  Two agents, identical 503. Watch the order count.'));

  for (const [label, run] of [
    ['NAIVE — treats the error as "it did not happen"', naiveAgent],
    ['CORRECT — check-then-retry', correctAgent],
  ] as const) {
    const session = await connect('food', createMock({ seed: 'demo' }));
    session.mock.scenario('place-order-5xx-but-placed');

    log();
    log(`  ${c.bold(label)}`);
    const count = await run(session);
    const verdict =
      count === 1
        ? c.green(`  ✓ ${count} order placed — correct`)
        : c.red(`  ✗ ${count} orders placed — dinner arrives twice, the customer pays twice`);
    log(verdict);
    await session.close();
  }

  log();
  log(
    c.dim('  A bare retry would have hit an empty cart — placement clears it. The danger is\n') +
      c.dim('  an agent that re-runs its plan. That is exactly what an LLM does with a failure\n') +
      c.dim('  it does not understand, which is why the guard belongs in code, not the prompt.'),
  );
}

// ─── Act 3 — a taste of the rest ────────────────────────────────────────────

async function otherFailures(): Promise<void> {
  heading('ACT 3 — Other failures you can summon on demand');

  const cases: Array<[string, string, () => Promise<string>]> = [
    [
      'cart-expired',
      'user walked away mid-conversation',
      async () => {
        const s = await connect('food', createMock({ seed: 'demo' }));
        await s.call('update_food_cart', {
          restaurantId: 'rest_42',
          addressId: HOME,
          cartItems: [{ menu_item_id: 'item_101', quantity: 1 }],
        });
        s.mock.scenario('cart-expired');
        const r = await s.call('get_food_cart', { addressId: HOME });
        await s.close();
        return r.success ? 'no failure' : r.message;
      },
    ],
    [
      'stock-out-after-search',
      'in stock at search, gone at cart',
      async () => {
        const s = await connect('instamart', createMock({ seed: 'demo' }));
        await s.call('search_products', { addressId: HOME, query: 'milk' });
        s.mock.scenario('stock-out-after-search');
        const r = await s.call('update_cart', {
          selectedAddressId: HOME,
          items: [{ spinId: 'spin_milk_1l', quantity: 2 }],
        });
        await s.close();
        return r.success ? 'no failure' : r.message;
      },
    ],
    [
      'min-order-not-met',
      'Instamart cart under ₹99',
      async () => {
        const s = await connect('instamart', createMock({ seed: 'demo' }));
        await s.call('update_cart', {
          selectedAddressId: HOME,
          items: [{ spinId: 'spin_salt_1kg', quantity: 1 }],
        });
        const r = await s.call('checkout', { addressId: HOME, paymentMethod: 'Cash' });
        await s.close();
        return r.success ? 'no failure' : r.message;
      },
    ],
    [
      '₹1000 cart cap',
      'a beta restriction, enforced server-side',
      async () => {
        const s = await connect('food', createMock({ seed: 'demo' }));
        await s.call('update_food_cart', {
          restaurantId: 'rest_23',
          addressId: HOME,
          cartItems: [{ menu_item_id: 'item_301', quantity: 3 }],
        });
        const r = await s.call('place_food_order', { addressId: HOME, paymentMethod: 'Cash' });
        await s.close();
        return r.success ? 'no failure' : r.message;
      },
    ],
    [
      'address-not-serviceable',
      'the farmhouse address',
      async () => {
        const s = await connect('instamart', createMock({ seed: 'demo' }));
        const r = await s.call('search_products', {
          addressId: 'addr_01HXYZFARM',
          query: 'milk',
        });
        await s.close();
        return r.success ? 'no failure' : r.message;
      },
    ],
  ];

  for (const [name, why, run] of cases) {
    const message = await run();
    log(`  ${c.bold(name.padEnd(28))} ${c.dim(why)}`);
    log(`    ${c.red('✗')} "${message}"`);
  }

  log();
  log(c.dim('  16 scenarios total — `npx swiggy-mcp-mock --list-scenarios`'));
}

// ─── Act 4 — the payment quirk ──────────────────────────────────────────────

async function paymentQuirk(): Promise<void> {
  heading('ACT 4 — The quirk that will bite you');

  const s = await connect('food', createMock({ seed: 'demo', paymentOutcome: 'failed' }));
  await s.call('update_food_cart', {
    restaurantId: 'rest_42',
    addressId: HOME,
    cartItems: [{ menu_item_id: 'item_101', quantity: 1 }],
  });
  const placed = await s.call('place_food_order', {
    addressId: HOME,
    paymentMethod: 'UPI',
    intentApp: 'com.phonepe.app',
  });
  if (!placed.success) throw new Error('expected the order to be created');
  const order = placed.data as { paasId: string; orderId: string; bridgeUrl: string };

  log(c.dim('  Headless UPI: we hand the user a link instead of rendering a QR.'));
  log(`  ${c.cyan('→')} ${order.bridgeUrl}`);
  log();

  const status = await s.call('check_payment_status', {
    paasId: order.paasId,
    orderId: order.orderId,
    addressId: HOME,
    lat: 12.9352,
    lng: 77.6245,
  });

  log(`  The payment ${c.red('FAILED')}. Here is what check_payment_status returns:`);
  log();
  log(`    read succeeded:  ${c.green(String(status.success))}   ${c.red('← the READ is fine')}`);
  if (status.success) {
    const d = status.data as { status: string; isTerminalFailure: boolean };
    log(`    data.status:     ${c.red(d.status)}`);
    log(`    isTerminalFailure: ${String(d.isTerminalFailure)}`);
  }
  log();
  log(
    c.dim('  A terminal payment failure is still a *successful status read*. A client that\n') +
      c.dim('  branches on `success` tells the user their food is on the way. You must read\n') +
      c.dim('  data.status. This is documented, easy to miss, and now impossible to miss.'),
  );

  await s.close();
}

// ─── main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  log();
  log(c.bold('  swiggy-mcp-mock — a tour'));
  log(c.dim('  Nothing here touches the network. No Swiggy account involved.'));

  await happyPath();
  await theTrap();
  await otherFailures();
  await paymentQuirk();

  heading('Done');
  log('  Everything above is asserted in the test suite:  ' + c.bold('pnpm test'));
  log('  Run it as a real server:  ' + c.bold('npx swiggy-mcp-mock --port 5100'));
  log();
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exitCode = 1;
});
