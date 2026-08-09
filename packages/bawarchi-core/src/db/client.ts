import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema.js';

/**
 * The database handle.
 *
 * SQLite via better-sqlite3, and the fact that it is **synchronous** is the
 * reason for the choice rather than an accident of it. The confirmation gate
 * consumes a token before any `await`, which is what stops two taps arriving in
 * the same tick from both getting through. An async driver would put a
 * suspension point in the middle of that check and quietly remove the
 * guarantee. A synchronous store keeps it exactly as the in-memory one had it.
 *
 * One household per file. This is not a multi-tenant service and pretending
 * otherwise would buy complexity nobody has asked for yet.
 */

export type BawarchiDb = ReturnType<typeof drizzle<typeof schema>>;

export interface OpenOptions {
  /** Path to the database file, or `:memory:`. */
  file: string;
  /**
   * Apply pending migrations on open. On by default: a process that starts
   * against an out-of-date schema fails in a much worse place than startup.
   */
  migrateOnOpen?: boolean;
  /** Log every statement. Never enable in production — rows carry user text. */
  verbose?: boolean;
}

export interface OpenedDatabase {
  db: BawarchiDb;
  /** The raw handle, for pragmas and `close()`. */
  sqlite: Database.Database;
  close(): void;
}

/** Ships beside the built output; two levels up from `dist/db` and `src/db` alike. */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'drizzle');

export function openDatabase(options: OpenOptions): OpenedDatabase {
  const sqlite = new Database(options.file, options.verbose ? { verbose: console.log } : {});

  // WAL lets the webhook handler read while a trigger writes, instead of the
  // two blocking each other. Irrelevant for `:memory:`, harmless to set.
  if (options.file !== ':memory:') sqlite.pragma('journal_mode = WAL');
  // Durability over throughput. The volume here is a few writes per meal.
  sqlite.pragma('synchronous = FULL');
  sqlite.pragma('foreign_keys = ON');
  // Fail fast rather than hang if a trigger and a reply collide.
  sqlite.pragma('busy_timeout = 5000');

  const db = drizzle(sqlite, { schema });

  if (options.migrateOnOpen !== false) {
    migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  }

  return {
    db,
    sqlite,
    close: () => {
      sqlite.close();
    },
  };
}

export { schema };
