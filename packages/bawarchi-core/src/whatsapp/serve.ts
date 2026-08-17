import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { SwiggySession } from '@bawarchi/swiggy-kit';
import { actorOrSystem } from '../actor-scope.js';
import { BawarchiAgent } from '../agent.js';
import type { SwiggyCall } from '../agent.js';
import { openDatabase } from '../db/client.js';
import { loadIdentitySecrets, logKey } from '../db/identity.js';
import { BawarchiStore } from '../db/store.js';
import { OrderExecutor } from '../executor.js';
import { ConfirmationGate } from '../gate.js';
import { renderContext } from '../prompt.js';
import { providerFromEnv } from '../provider/from-env.js';
import { surfaceOptions } from '../surfaces.js';
import type { SurfaceName } from '../surfaces.js';
import { careTools } from '../care/tools.js';
import { shoppingTools } from '../kitchen/shopping.js';
import { kitchenTools } from '../kitchen/tools.js';
import { TrajectoryRecorder, recordGateAudit } from '../trajectory.js';
import { fileSink } from '../trajectory-sink.js';
import { TriggerEngine } from '../triggers/engine.js';
import { PANTRY_TRIGGER_KIND, pantryTrigger } from '../triggers/pantry.js';
import { pantryTools } from '../triggers/pantry-tools.js';
import { scheduleTools } from '../triggers/schedule-tools.js';
import { TIFFIN_TRIGGER_KIND, tiffinTrigger } from '../triggers/tiffin.js';
import { ExecutorEvents, InboundRouter } from './router.js';
import { KapsoSender, KapsoTemplateSender, ServiceWindowSender } from './sender.js';
import {
  EVENT_HEADER,
  MESSAGE_RECEIVED_EVENT,
  SIGNATURE_HEADER,
  parseInbound,
  verifySignature,
} from './webhook.js';

/**
 * The composition root: everything wired once, from env, at startup.
 *
 * The wiring *is* the security argument, so it reads top to bottom:
 * identity secrets → database → durable proposal store → gate (audited into
 * the trajectory) → agent (which cannot buy) → executor (which can, behind
 * the gate) → router (the only caller of confirm) → verified webhook.
 *
 *   pnpm --filter @bawarchi/core serve
 */

export interface ServeOptions {
  env?: NodeJS.ProcessEnv;
  port?: number;
  log?: (line: string) => void;
}

export function startBawarchi(options: ServeOptions = {}): Server {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));

  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} must be set. See .env.example.`);
    return value;
  };

  /**
   * An env var's value, treating empty as absent.
   *
   * `.env.example` ships optional keys as bare `KEY=`, so a copied file has
   * them present-and-empty rather than missing. `??` only falls back on
   * undefined, so an empty string wins and silently beats the real fallback —
   * which is how a valid Swiggy token on disk got reported as "No Swiggy
   * token" on a first run.
   */
  const optional = (name: string): string | undefined => {
    const value = env[name];
    return value !== undefined && value.trim() !== '' ? value : undefined;
  };

  // ── secrets and state ─────────────────────────────────────────────────────
  const secrets = loadIdentitySecrets(env);
  const { db } = openDatabase({ file: optional('BAWARCHI_DB_FILE') ?? './bawarchi.db' });
  const store = new BawarchiStore({ db, secrets });

  // ── Swiggy ────────────────────────────────────────────────────────────────
  // The 5-day token, from env or from where `pnpm conformance:login` puts it.
  const accessToken = optional('SWIGGY_ACCESS_TOKEN') ?? readStoredSwiggyToken(env);
  if (!accessToken) {
    throw new Error(
      'No Swiggy token. Run `pnpm conformance:login`, or set SWIGGY_ACCESS_TOKEN.',
    );
  }
  const session = new SwiggySession({
    accessToken,
    onToolCall: (call) => {
      // The required observability line, produced structurally: metadata only,
      // no bodies, and the identity is the peppered digest the async scope
      // carries — never a phone number, and never absent from the row.
      const userId = actorOrSystem();
      store.recordToolCall(userId, {
        tool: call.tool,
        domain: call.domain,
        status: call.status,
        durationMs: call.durationMs,
        attempts: call.attempts,
        sessionId: call.sessionId,
        errorCode: call.errorCode,
        reportId: call.reportId,
      });
      log(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: 'mcp_tool_call',
          tool: call.tool,
          domain: call.domain,
          user_id_hash: logKey(userId),
          session_id: call.sessionId,
          duration_ms: call.durationMs,
          status: call.status,
          attempts: call.attempts,
          ...(call.errorCode ? { error_code: call.errorCode } : {}),
          ...(call.reportId ? { report_id: call.reportId } : {}),
        }),
      );
    },
  });
  // The session's `call` is typed per tool; the agent's surface is dynamic
  // strings it has already validated against the captured catalogue.
  const call: SwiggyCall = (domain, tool, args) =>
    session.call(domain, tool as never, args as never);

  // ── the spine ─────────────────────────────────────────────────────────────
  const recorder = new TrajectoryRecorder(`run-${Date.now()}`, {
    // Durable and redacted; the in-memory window stays bounded so a long-lived
    // process does not grow an array with traffic.
    sink: fileSink({ file: optional('BAWARCHI_TRAJECTORY_FILE') ?? './trajectories/run.jsonl' }),
  });
  const gate = new ConfirmationGate({
    store: store.proposals,
    onAudit: recordGateAudit(recorder),
  });
  // Which model answers is an env choice — see `providerFromEnv`. OpenAI by
  // default; Groq is the same adapter at a different host.
  const provider = providerFromEnv(env);
  log(`model provider: ${provider.id}/${provider.model}`);

  // Local tools — our own state, no Swiggy call, no money. They read the
  // household from the async actor scope rather than an argument.
  const allLocalTools = [
    ...pantryTools(store),
    ...scheduleTools(store),
    ...kitchenTools({ store, call }),
    ...shoppingTools(call),
    ...careTools(store),
  ];

  // One agent per surface, each on the tools its job actually needs. Chat holds
  // everything because a person can ask for anything; a scheduled restock holds
  // Instamart and the pantry and nothing else. See `surfaces.ts`.
  const agentFor = (surface: SurfaceName): BawarchiAgent =>
    new BawarchiAgent({
      provider,
      call,
      gate,
      recorder,
      ...surfaceOptions(surface, allLocalTools),
    });

  const agent = agentFor('chat');
  const triggerAgents: Record<string, BawarchiAgent> = {
    [PANTRY_TRIGGER_KIND]: agentFor('pantry_check'),
    [TIFFIN_TRIGGER_KIND]: agentFor('tiffin'),
  };
  const surfaceSizes = [`chat=${agent.toolSurface.definitions.length}`];
  for (const [kind, triggerAgent] of Object.entries(triggerAgents)) {
    surfaceSizes.push(`${kind}=${triggerAgent.toolSurface.definitions.length}`);
  }
  log(`tool surfaces: ${surfaceSizes.join(' ')}`);
  const executorEvents = new ExecutorEvents();
  const executor = new OrderExecutor({
    call,
    gate,
    orders: store,
    recorder,
    onEvent: (event) => executorEvents.dispatch(event),
  });
  const kapso = {
    apiKey: need('KAPSO_API_KEY'),
    phoneNumberId: need('KAPSO_PHONE_NUMBER_ID'),
  };
  const sender = new KapsoSender(kapso);
  // The 24-hour rule, made structural: proactive sends go through this and it
  // will not emit free-form text outside the window. Until a UTILITY template
  // is approved, `nudgeTemplate` stays unset and out-of-window triggers are
  // suppressed rather than sent and rejected.
  const proactive = new ServiceWindowSender({
    sender,
    templates: new KapsoTemplateSender(kapso),
    ...(optional('KAPSO_NUDGE_TEMPLATE')
      ? {
          nudgeTemplate: {
            name: optional('KAPSO_NUDGE_TEMPLATE')!,
            languageCode: optional('KAPSO_NUDGE_TEMPLATE_LANG') ?? 'en',
          },
        }
      : {}),
  });
  const router = new InboundRouter({
    store,
    proposals: store.proposals,
    gate,
    agent,
    executor,
    executorEvents,
    sender,
    // The remembered address travels with every turn.
    //
    // `address_remember` has always written one and `renderContext` has always
    // known how to render it — but nothing joined the two, so the model never
    // saw it and asked "kaunsa address?" on every single request, including
    // immediately after being told. Reading it here costs one indexed lookup
    // and removes the most repetitive thing in the product.
    contextFor: (userId) =>
      renderContext({
        localTime: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
        ...(store.user(userId)?.defaultAddressId
          ? { addressId: store.user(userId)!.defaultAddressId! }
          : {}),
      }),
    onError: (err) => log(`router error: ${err instanceof Error ? err.message : String(err)}`),
  });

  // ── triggers ──────────────────────────────────────────────────────────────
  // The clock as an input. Note what it is given: an agent that cannot buy and
  // a sender that respects the 24-hour rule. It is given no executor, because a
  // trigger's job ends at the confirmation card — the tap comes back through
  // the webhook and runs the one placement path everything else runs.
  const triggers = new TriggerEngine({
    store,
    agentFor: (kind) => triggerAgents[kind],
    sender: proactive,
    secrets,
    handlers: [pantryTrigger, tiffinTrigger],
    recorder,
    log,
    onError: (err) => log(`trigger error: ${err instanceof Error ? err.message : String(err)}`),
  });
  // Said out loud, because `trigger_set` stays on the chat surface either way:
  // with the engine stopped a household can schedule a routine, be told it is
  // set, and never hear from it again. Which state we are in should not require
  // reading the env.
  if (env['BAWARCHI_TRIGGERS'] !== 'off') {
    const pollMs = Number(env['BAWARCHI_TRIGGER_POLL_MS'] ?? 60_000);
    triggers.start(pollMs);
    log(`triggers: on (polling every ${Math.round(pollMs / 1000)}s)`);
  } else {
    log('triggers: OFF — scheduled routines will be saved but never run');
  }

  // ── the webhook ───────────────────────────────────────────────────────────
  const webhookSecret = need('KAPSO_WEBHOOK_SECRET');

  const startedAt = Date.now();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    // Liveness, on its own path.
    //
    // `GET /webhook` already answered, and was being used for this, but that
    // conflates two things: one is a contract with the messaging provider and
    // the other is a probe anyone may call. Keeping them apart means a keep-warm
    // pinger cannot appear in the logs as webhook traffic, and the webhook
    // handler can change without breaking monitoring.
    //
    // Deliberately says almost nothing. It is public and unauthenticated, so
    // uptime is the most it should reveal — not the provider, the model, the
    // household count, or whether a Swiggy token is loaded, all of which would
    // be useful to someone deciding whether this host is worth attacking.
    if (req.method === 'GET' && url.pathname === '/health') {
      res
        .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ status: 'ok', uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000) }));
      return;
    }

    // Webhook verification handshake.
    //
    // A provider will not deliver to an endpoint it has not verified, and the
    // handshake is a GET carrying a challenge to echo back verbatim. This used
    // to fall through to the 404 below, so verification could never complete
    // and not one message was ever delivered — while every other part of the
    // chain looked healthy. The signed POST path is unaffected: a challenge is
    // public, carries no payload, and grants nothing.
    if (req.method === 'GET' && url.pathname === '/webhook') {
      const challenge = url.searchParams.get('hub.challenge') ?? url.searchParams.get('challenge');
      log(`webhook verification GET${challenge ? ' (challenge echoed)' : ' (no challenge param)'}`);
      if (challenge !== null) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(challenge);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }

    if (req.method !== 'POST' || url.pathname !== '/webhook') {
      // Logged, not silently dropped. A provider probing an endpoint we do not
      // serve is exactly the thing you need to see, and a bare 404 hides it —
      // which is how the missing GET above went unnoticed.
      log(`unmatched request: ${req.method ?? '?'} ${req.url ?? '?'}`);
      res.writeHead(404).end();
      return;
    }
    void readBody(req).then((raw) => {
      // Signature over the RAW body, before any parsing.
      if (!verifySignature(raw, headerOf(req, SIGNATURE_HEADER), webhookSecret)) {
        res.writeHead(401).end();
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        res.writeHead(400).end();
        return;
      }

      const event = headerOf(req, EVENT_HEADER);
      const inbound = parseInbound(event, payload);

      // Ack immediately: WhatsApp redelivers on any non-2xx, and the dedupe
      // plus durable proposals make at-most-once processing safe even if we
      // die after this line. Slow handling here would just cause redeliveries.
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');

      // A message-received delivery that yields nothing is worth a line. Acking
      // it is still right — redelivery would not help — but silence here is how
      // a payload-shape change looks from the outside: a healthy 200, a green
      // delivery log at the provider, and a household waiting on a reply that
      // no code was ever going to send.
      if (event === MESSAGE_RECEIVED_EVENT && inbound.length === 0) {
        log(`message.received parsed to nothing (${raw.length}B) — payload shape?`);
      }

      for (const message of inbound) {
        void router.handle(message).catch((err) => {
          log(`unhandled router failure: ${err instanceof Error ? err.stack : String(err)}`);
        });
      }
    });
  });

  // ── housekeeping ──────────────────────────────────────────────────────────
  // Two things rot if nobody sweeps them: proposals that nobody answered stay
  // `pending` forever and keep matching "is there something to confirm?", and
  // the message log grows without limit. Both are cheap; neither is urgent,
  // which is exactly why they need a timer rather than a good intention.
  const housekeeping = setInterval(
    () => {
      try {
        const expired = gate.expireStale();
        const purged = store.purgeMessagesBefore(Date.now() - MESSAGE_RETENTION_MS);
        if (expired > 0 || purged > 0) {
          log(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: 'housekeeping',
              proposals_expired: expired,
              messages_purged: purged,
            }),
          );
        }
        const stuck = store.unreconciledOrders();
        if (stuck.length > 0) {
          // Loud on purpose. Every row is a household that may or may not have
          // dinner coming, and the only way to close one is for a person to look.
          log(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: 'orders_awaiting_reconciliation',
              count: stuck.length,
              oldest_at: stuck[0]?.createdAt,
            }),
          );
        }
      } catch (err) {
        log(`housekeeping failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    Number(env['BAWARCHI_HOUSEKEEPING_MS'] ?? HOUSEKEEPING_INTERVAL_MS),
  );
  // Never hold the process open for a sweep.
  housekeeping.unref();
  server.on('close', () => clearInterval(housekeeping));

  const port = options.port ?? Number(env['PORT'] ?? 3000);
  server.listen(port, () => log(`Bawarchi listening on :${port} (POST /webhook)`));
  return server;
}

/** Hourly. The work is trivial and nothing here is time-critical. */
const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;

/**
 * How long conversation history is kept.
 *
 * Thirty days matches the WhatsApp session lifetime, so we hold context for
 * exactly as long as the platform considers the conversation live. Retention is
 * a product decision as much as a technical one; this is the number to change.
 */
const MESSAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readStoredSwiggyToken(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const configHome = env['XDG_CONFIG_HOME'] ?? join(env['HOME'] ?? '', '.config');
    const raw = readFileSync(join(configHome, 'bawarchi', 'swiggy-token.json'), 'utf8');
    const parsed = JSON.parse(raw) as { accessToken?: string };
    return typeof parsed.accessToken === 'string' ? parsed.accessToken : undefined;
  } catch {
    return undefined;
  }
}

// Direct invocation: `tsx src/whatsapp/serve.ts` or the built dist equivalent.
if (process.argv[1]?.endsWith('serve.ts') || process.argv[1]?.endsWith('serve.js')) {
  startBawarchi();
}

export type { ServerResponse };
