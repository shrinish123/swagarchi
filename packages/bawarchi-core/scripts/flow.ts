/**
 * Drive the whole WhatsApp flow locally, against live Swiggy, printing
 * everything.
 *
 * This exists because the alternative was the loop we were actually in: change
 * one line, deploy, poke it over WhatsApp, read the logs, guess again — where
 * each deploy also erased the state the next step depended on, so the same
 * symptom kept reappearing for different reasons.
 *
 * Here the store is a real file that survives between runs, the sender prints
 * instead of messaging anyone, and every tool call is visible as it happens.
 * The agent, router, gate and executor are the production ones, wired exactly
 * as `serve.ts` wires them.
 *
 *   pnpm --filter @bawarchi/core flow
 *   pnpm --filter @bawarchi/core flow -- --fresh    # start from an empty store
 */
import { rmSync } from 'node:fs';
import { SwiggySession } from '@bawarchi/swiggy-kit';
import { BawarchiAgent } from '../src/agent.js';
import type { SwiggyCall } from '../src/agent.js';
import { careTools } from '../src/care/tools.js';
import { openDatabase } from '../src/db/client.js';
import { loadIdentitySecrets } from '../src/db/identity.js';
import { BawarchiStore } from '../src/db/store.js';
import { OrderExecutor } from '../src/executor.js';
import { ConfirmationGate } from '../src/gate.js';
import { shoppingTools } from '../src/kitchen/shopping.js';
import { kitchenTools } from '../src/kitchen/tools.js';
import { renderContext } from '../src/prompt.js';
import { providerFromEnv } from '../src/provider/from-env.js';
import { surfaceOptions } from '../src/surfaces.js';
import { pantryTools } from '../src/triggers/pantry-tools.js';
import { scheduleTools } from '../src/triggers/schedule-tools.js';
import { ExecutorEvents, InboundRouter } from '../src/whatsapp/router.js';
import type { SendReceipt, WhatsAppButton, WhatsAppListRow } from '../src/whatsapp/sender.js';

const DB_FILE = './flow.db';
const PHONE = '917350032932';

if (process.argv.includes('--fresh')) {
  for (const f of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    try {
      rmSync(f);
    } catch {
      /* not there */
    }
  }
  console.log('(fresh store)\n');
}

/** Prints instead of sending. What the household would have seen. */
class PrintingSender {
  /** The rows most recently offered, so a script step can tap one. */
  lastRows: readonly WhatsAppListRow[] = [];

  sendText(_to: string, body: string): Promise<SendReceipt> {
    console.log(`\n  BOT ─────────────────────────────────\n${indent(body)}\n`);
    return Promise.resolve({ providerId: 'local' });
  }

  sendButtons(_to: string, body: string, buttons: readonly WhatsAppButton[]): Promise<SendReceipt> {
    console.log(`\n  BOT (card) ──────────────────────────\n${indent(body)}`);
    console.log(`     [${buttons.map((b) => b.title).join('] [')}]\n`);
    return Promise.resolve({ providerId: 'local' });
  }

  sendList(
    _to: string,
    body: string,
    buttonText: string,
    rows: readonly WhatsAppListRow[],
  ): Promise<SendReceipt> {
    this.lastRows = rows;
    console.log(`\n  BOT (list) ──────────────────────────\n${indent(body)}`);
    console.log(`     button: ${buttonText}`);
    for (const row of rows) console.log(`     • ${row.title}${row.description ? ` — ${row.description}` : ''}`);
    console.log('');
    return Promise.resolve({ providerId: 'local' });
  }
}

const indent = (s: string): string =>
  s
    .split('\n')
    .map((l) => `  ${l}`)
    .join('\n');

async function main(): Promise<void> {
  const env = process.env;
  const secrets = loadIdentitySecrets(env);
  const { db } = openDatabase({ file: DB_FILE });
  const store = new BawarchiStore({ db, secrets });

  const accessToken = env['SWIGGY_ACCESS_TOKEN'];
  if (!accessToken) throw new Error('SWIGGY_ACCESS_TOKEN missing');

  let calls = 0;
  const session = new SwiggySession({
    accessToken,
    onToolCall: (c) => {
      calls += 1;
      console.log(
        `    → ${c.domain}/${c.tool} ${c.status} ${c.durationMs}ms` +
          (c.errorCode ? ` [${c.errorCode}]` : ''),
      );
    },
  });
  const call: SwiggyCall = (domain, tool, args) => session.call(domain, tool as never, args as never);

  const gate = new ConfirmationGate({ store: store.proposals });
  const provider = providerFromEnv(env);
  const localTools = [
    ...pantryTools(store),
    ...scheduleTools(store),
    ...kitchenTools({ store, call }),
    ...shoppingTools(call),
    ...careTools(store),
  ];
  const agent = new BawarchiAgent({ provider, call, gate, ...surfaceOptions('chat', localTools) });
  const executorEvents = new ExecutorEvents();
  const executor = new OrderExecutor({
    call,
    gate,
    orders: store,
    onEvent: (e) => console.log(`    executor: ${e.kind}`),
  });
  const sender = new PrintingSender();

  const router = new InboundRouter({
    store,
    proposals: store.proposals,
    gate,
    agent,
    executor,
    executorEvents,
    sender,
    contextFor: (userId) =>
      renderContext({
        localTime: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
        ...(store.user(userId)?.defaultAddressId
          ? { addressId: store.user(userId)!.defaultAddressId! }
          : {}),
      }),
    onError: (err) => console.log(`    ROUTER ERROR: ${err instanceof Error ? err.stack : String(err)}`),
  });

  const script = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const turns = script.length > 0 ? script : DEFAULT_SCRIPT;

  for (const [i, text] of turns.entries()) {
    console.log(`\n══ ${i + 1}/${turns.length} ─ YOU: ${text}`);
    const before = Date.now();
    const callsBefore = calls;
    // `tap:2` selects the second row of the last list, arriving exactly as
    // WhatsApp delivers it. Driving only text is how a whole interactive path
    // went untested while looking fine.
    const tap = /^tap:(\d+)$/.exec(text);
    if (tap) {
      const row = sender.lastRows[Number(tap[1]) - 1];
      if (!row) {
        console.log(`    (no row ${tap[1]} on offer — it did not ask, skipping)`);
        continue;
      }
      console.log(`    (tapping "${row.title}")`);
      await router.handle({
        kind: 'button',
        providerId: `local.${Date.now()}.${i}`,
        from: PHONE,
        buttonId: row.id,
        buttonTitle: row.title,
      });
    } else {
      await router.handle({
        kind: 'text',
        providerId: `local.${Date.now()}.${i}`,
        from: PHONE,
        text,
      });
    }
    console.log(
      `    (${Math.round((Date.now() - before) / 1000)}s, ${calls - callsBefore} swiggy calls)`,
    );
  }
  console.log('\ndone.');
}

const DEFAULT_SCRIPT = [
  'https://www.instagram.com/reel/ChmdzKiAdD-/?igsh=MW1jeGpsMmVibjk0Mg==',
  'rice aur cooking oil ghar pe hai. baaki sab ka Instamart cart bana do',
];

main().catch((err) => {
  console.error('\nFLOW FAILED:', err instanceof Error ? err.stack : err);
  process.exit(1);
});
