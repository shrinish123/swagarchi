import type { Config } from 'drizzle-kit';

/**
 * Migrations are generated, not hand-written: the schema in `src/db/schema.ts`
 * is the source of truth, and `pnpm --filter @bawarchi/core db:generate` keeps
 * `drizzle/` in step with it. The generated SQL is committed and shipped —
 * `openDatabase()` applies it at startup, so a deploy never runs drizzle-kit.
 */
export default {
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
} satisfies Config;
