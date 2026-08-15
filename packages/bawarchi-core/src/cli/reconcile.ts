import { openDatabase } from '../db/client.js';
import { loadIdentitySecrets, logKey } from '../db/identity.js';
import { BawarchiStore } from '../db/store.js';
import { formatPaise } from '../proposal.js';

/**
 * The reconcile queue, for a human.
 *
 * `placeOrderSafely` can end `indeterminate`: the placement call failed, the
 * verification read could not establish whether an order landed, and we
 * deliberately did not retry. That row is not a report — it is a household that
 * may or may not have dinner coming, and nothing in the system can close it.
 * Only a person looking at the Swiggy app can.
 *
 * Deliberately a CLI and not an HTTP route. The rows carry order totals and
 * hashed identities; putting them behind an unauthenticated endpoint on a
 * process whose only other route is a signed webhook would be the weakest thing
 * in the deployment.
 *
 *   pnpm --filter @bawarchi/core reconcile
 *   pnpm --filter @bawarchi/core reconcile <orderRowId> [swiggyOrderId]
 */

export function runReconcile(argv: readonly string[], env = process.env): number {
  const secrets = loadIdentitySecrets(env);
  const opened = openDatabase({ file: env['BAWARCHI_DB_FILE'] ?? './bawarchi.db' });
  const store = new BawarchiStore({ db: opened.db, secrets });

  try {
    const [id, swiggyOrderId] = argv;

    if (id === undefined) {
      const queue = store.unreconciledOrders();
      if (queue.length === 0) {
        console.log('Nothing awaiting reconciliation.');
        return 0;
      }
      console.log(`${queue.length} order(s) we could not establish either way:\n`);
      for (const row of queue) {
        console.log(
          [
            `  ${row.id}`,
            `    household   ${logKey(row.userId)}`,
            `    placed      ${new Date(row.createdAt).toISOString()}`,
            `    domain      ${row.domain}`,
            `    worth       ${formatPaise(row.totalPaise)}`,
            `    swiggy id   ${row.swiggyOrderId ?? '(none — this is why it is here)'}`,
          ].join('\n'),
        );
      }
      console.log(
        '\nCheck each in the Swiggy app, then close it:\n' +
          '  pnpm --filter @bawarchi/core reconcile <id> [swiggyOrderId]\n' +
          'Pass the Swiggy order id if the order did land; omit it if it did not.',
      );
      return 0;
    }

    const match = store.unreconciledOrders().find((row) => row.id === id);
    if (!match) {
      console.error(`No unreconciled order with id ${id}.`);
      return 1;
    }

    store.reconcileOrder(id, swiggyOrderId);
    console.log(
      swiggyOrderId
        ? `Closed ${id} — the order landed as ${swiggyOrderId}.`
        : `Closed ${id} — recorded as never placed.`,
    );
    return 0;
  } finally {
    opened.close();
  }
}

if (process.argv[1]?.endsWith('reconcile.ts') || process.argv[1]?.endsWith('reconcile.js')) {
  process.exit(runReconcile(process.argv.slice(2)));
}
