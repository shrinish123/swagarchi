import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import pg from 'pg';
import * as schema from './schema.js';

/**
 * The database handle.
 *
 * Postgres, and the move off SQLite was not about scale. State lived on the
 * container filesystem, and the hosting gives a free instance no disk — so the
 * pantry, the scheduled routines and every *pending proposal* were erased on
 * each deploy and each fifteen-minute sleep. The visible symptom was an agent
 * that asked for the delivery address it had just been told, and a confirmation
 * card that was refused when tapped a few minutes later. Both are correct
 * behaviour on top of a database that keeps forgetting.
 *
 * **Two drivers, one dialect.** Production uses node-postgres against Neon.
 * Tests use PGlite, which is Postgres compiled to WebAssembly and running
 * in-process: no server to start, no port to race on, and — the part that
 * matters — the same SQL. A test suite on a different engine from production is
 * a test suite that agrees with itself and nothing else, which is exactly how
 * the `int4` overflow below would have been missed.
 *
 * Timestamps are `bigint` for that reason; see `schema.ts`.
 *
 * The store built on this is asynchronous, which the confirmation gate used to
 * forbid. It no longer does: the pending → confirmed transition is a single
 * conditional UPDATE (`ProposalStore.confirmPending`), so the guarantee comes
 * from the statement rather than from the driver happening to be synchronous —
 * and unlike the old arrangement it holds across more than one instance.
 */

export type BawarchiDb =
  | ReturnType<typeof drizzlePg<typeof schema>>
  | ReturnType<typeof drizzlePglite<typeof schema>>;

export interface OpenOptions {
  /**
   * Postgres connection string. Omit for an in-process PGlite database, which
   * is what tests use.
   */
  url?: string | undefined;
  /**
   * Apply pending migrations on open. On by default: a process that starts
   * against an out-of-date schema fails in a much worse place than startup.
   */
  migrateOnOpen?: boolean;
  /** Connection pool ceiling. Neon's free tier pools on its side too. */
  maxConnections?: number;
}

export interface OpenedDatabase {
  db: BawarchiDb;
  close(): Promise<void>;
}

/** Ships beside the built output; two levels up from `dist/db` and `src/db` alike. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drizzle');

export async function openDatabase(options: OpenOptions = {}): Promise<OpenedDatabase> {
  if (!options.url) {
    // In-process Postgres. Each call gets its own, so tests do not share state.
    const client = new PGlite();
    const db = drizzlePglite(client, { schema });
    if (options.migrateOnOpen !== false) {
      await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });
    }
    return { db, close: () => client.close() };
  }

  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.maxConnections ?? 5,
    // Neon closes idle connections on its side; reconnecting is cheap and a
    // stale socket surfaces as a query error at the worst possible moment.
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  const db = drizzlePg(pool, { schema });
  if (options.migrateOnOpen !== false) {
    await migratePg(db, { migrationsFolder: MIGRATIONS_DIR });
  }
  return { db, close: () => pool.end() };
}

export { schema };
