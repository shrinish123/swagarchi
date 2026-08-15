import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Which household a piece of async work belongs to.
 *
 * The problem this solves is narrow and specific. `SwiggySession` is built once
 * per process and its `onToolCall` hook is where the required observability
 * line is produced — but the hook fires deep inside a call it did not start,
 * and the schema demands a hashed user id on every `tool_calls` row. The
 * session has no idea who it is calling for.
 *
 * The alternative was threading a userId through `SwiggyCall`, and therefore
 * through the agent's dispatch, the executor's pipeline, and every helper in
 * between — widening the signature of the money path to carry a logging
 * concern. Async context keeps that path exactly as it was.
 *
 * What goes in here is **already a digest**. `rememberUser` hashes at the edge,
 * so this module never holds a phone number, and a scope that leaks into an
 * unrelated task leaks an opaque key.
 */

const storage = new AsyncLocalStorage<string>();

/** Run `fn` with every nested async operation attributed to `userId`. */
export function withActor<T>(userId: string, fn: () => T): T {
  return storage.run(userId, fn);
}

/**
 * The user the current work belongs to, if any.
 *
 * Undefined is a legitimate answer, not a bug: housekeeping sweeps and startup
 * probes call Swiggy with nobody on the other end. Callers record what they can
 * and carry on rather than inventing an owner.
 */
export function currentActor(): string | undefined {
  return storage.getStore();
}

/**
 * Owner recorded for work that belongs to no household — startup probes,
 * housekeeping sweeps.
 *
 * Deliberately not hash-shaped. A 64-hex sentinel would sit in the same column
 * as real digests and read as a user; this cannot be mistaken for one.
 */
export const SYSTEM_ACTOR = 'system';

/** The current actor, or the system sentinel. For columns that require one. */
export function actorOrSystem(): string {
  return storage.getStore() ?? SYSTEM_ACTOR;
}
