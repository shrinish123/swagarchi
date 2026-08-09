import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * OAuth 2.1 + PKCE (S256) against Swiggy, using Dynamic Client Registration so
 * no pre-provisioned client id is needed.
 *
 * Swiggy issues no refresh token in v1.0 — the 5-day access token *is* the
 * session, and expiry means re-running this whole interactive flow. That single
 * fact is the biggest open design question for Bawarchi's scheduled ordering,
 * and running this harness is the first place it becomes concrete.
 */

export const SWIGGY_BASE = 'https://mcp.swiggy.com';

/** Fixed so the DCR-registered redirect URI stays stable across logins. */
const CALLBACK_PORT = 7391;
const CALLBACK_PATH = '/callback';
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;

/** Token lives outside the repo, user-only readable. Never committed. */
export function tokenPath(): string {
  const configHome = process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config');
  return join(configHome, 'bawarchi', 'swiggy-token.json');
}

export interface StoredToken {
  accessToken: string;
  tokenType: string;
  scope: string;
  /** Epoch ms. */
  expiresAt: number;
  clientId: string;
  obtainedAt: number;
}

export async function loadToken(): Promise<StoredToken | undefined> {
  try {
    const raw = await readFile(tokenPath(), 'utf8');
    return JSON.parse(raw) as StoredToken;
  } catch {
    return undefined;
  }
}

export async function saveToken(token: StoredToken): Promise<void> {
  const path = tokenPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(token, null, 2)}\n`, { mode: 0o600 });
  // Re-assert the mode: writeFile's mode is ignored if the file already existed.
  await chmod(path, 0o600);
}

export function isExpired(token: StoredToken, skewMs = 60_000): boolean {
  return Date.now() + skewMs >= token.expiresAt;
}

export function describeToken(token: StoredToken): string {
  const daysLeft = (token.expiresAt - Date.now()) / 86_400_000;
  return daysLeft <= 0
    ? 'expired'
    : `valid for ${daysLeft.toFixed(1)} more day(s), scope "${token.scope}"`;
}

// ─── PKCE ───────────────────────────────────────────────────────────────────

interface Pkce {
  verifier: string;
  challenge: string;
}

function createPkce(): Pkce {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

// ─── Dynamic Client Registration ────────────────────────────────────────────

async function registerClient(): Promise<string> {
  const res = await fetch(`${SWIGGY_BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'bawarchi-conformance',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Dynamic client registration failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }

  const body = JSON.parse(text) as { client_id?: string };
  if (typeof body.client_id !== 'string') {
    throw new Error(`DCR response had no client_id: ${text.slice(0, 400)}`);
  }
  return body.client_id;
}

// ─── Authorization code capture ─────────────────────────────────────────────

interface CallbackResult {
  code: string;
  state: string;
}

/**
 * Serves the loopback redirect URI and resolves once Swiggy redirects back.
 * Returns a `close()` so the caller can always tear the listener down.
 */
function awaitCallback(expectedState: string): {
  result: Promise<CallbackResult>;
  close: () => void;
} {
  let resolve!: (value: CallbackResult) => void;
  let reject!: (err: Error) => void;
  const result = new Promise<CallbackResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${CALLBACK_PORT}`);
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end('Not found');
      return;
    }

    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');

    const reply = (status: number, heading: string, detail: string): void => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><meta charset="utf-8">` +
          `<title>Swiggy conformance</title>` +
          `<body style="font:16px/1.6 system-ui;max-width:34rem;margin:4rem auto;padding:0 1rem">` +
          `<h1 style="font-size:1.25rem">${heading}</h1><p>${detail}</p></body>`,
      );
    };

    if (error !== null) {
      reply(400, 'Authorization failed', `Swiggy returned <code>${error}</code>.`);
      reject(new Error(`Authorization denied: ${error}`));
      return;
    }
    if (code === null || state === null) {
      reply(400, 'Malformed redirect', 'Missing <code>code</code> or <code>state</code>.');
      reject(new Error('Callback missing code/state'));
      return;
    }
    // CSRF check — the whole reason `state` exists.
    if (state !== expectedState) {
      reply(400, 'State mismatch', 'Refusing to continue. Please retry the login.');
      reject(new Error('State mismatch — possible CSRF; aborting'));
      return;
    }

    reply(200, 'Connected ✅', 'You can close this tab and return to the terminal.');
    resolve({ code, state });
  });

  server.listen(CALLBACK_PORT, '127.0.0.1');
  server.on('error', (err) => {
    reject(
      new Error(
        `Could not listen on ${REDIRECT_URI} (${err.message}). ` +
          'Free the port and retry — the redirect URI is fixed so it stays registered.',
      ),
    );
  });

  return { result, close: () => server.close() };
}

function openBrowser(url: string): void {
  // Best-effort. The URL is always printed too, so a headless box still works.
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(opener, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    /* printed below regardless */
  }
}

// ─── Token exchange ─────────────────────────────────────────────────────────

interface TokenResponse {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

/**
 * Swiggy's docs show the token endpoint being called with a JSON body, which is
 * unusual — RFC 6749 specifies form encoding. We try JSON first (matching the
 * docs) and fall back to form encoding. Which one actually works is itself a
 * conformance finding worth reporting.
 */
async function exchangeCode(args: {
  code: string;
  verifier: string;
  clientId: string;
}): Promise<{ token: TokenResponse; encoding: 'json' | 'form' }> {
  const payload = {
    grant_type: 'authorization_code',
    code: args.code,
    code_verifier: args.verifier,
    redirect_uri: REDIRECT_URI,
    client_id: args.clientId,
  };

  const asJson = await fetch(`${SWIGGY_BASE}/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (asJson.ok) {
    return { token: (await asJson.json()) as TokenResponse, encoding: 'json' };
  }
  const jsonError = (await asJson.text()).slice(0, 300);

  const asForm = await fetch(`${SWIGGY_BASE}/auth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(payload).toString(),
  });
  if (asForm.ok) {
    return { token: (await asForm.json()) as TokenResponse, encoding: 'form' };
  }

  throw new Error(
    `Token exchange failed both ways.\n` +
      `  JSON body → HTTP ${asJson.status}: ${jsonError}\n` +
      `  Form body → HTTP ${asForm.status}: ${(await asForm.text()).slice(0, 300)}`,
  );
}

// ─── The flow ───────────────────────────────────────────────────────────────

export interface LoginResult {
  token: StoredToken;
  /** Which body encoding the token endpoint accepted — a doc-conformance note. */
  tokenEndpointEncoding: 'json' | 'form';
}

export async function login(log: (msg: string) => void): Promise<LoginResult> {
  log('Registering a client via Dynamic Client Registration…');
  const clientId = await registerClient();
  log(`  client_id: ${clientId}`);

  const pkce = createPkce();
  const state = randomBytes(16).toString('base64url');

  const authorizeUrl = new URL(`${SWIGGY_BASE}/auth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    state,
    scope: 'mcp:tools',
  }).toString();

  const callback = awaitCallback(state);
  try {
    log('');
    log('Opening your browser to complete phone + OTP…');
    log(`If it does not open, visit:\n  ${authorizeUrl.toString()}`);
    log('');
    openBrowser(authorizeUrl.toString());

    const { code } = await callback.result;
    log('Authorization code received. Exchanging for a token…');

    const { token, encoding } = await exchangeCode({
      code,
      verifier: pkce.verifier,
      clientId,
    });

    if (typeof token.access_token !== 'string') {
      throw new Error('Token response contained no access_token');
    }

    // Docs say 5 days; trust the response and fall back to 5 days.
    const expiresIn = typeof token.expires_in === 'number' ? token.expires_in : 432_000;
    const stored: StoredToken = {
      accessToken: token.access_token,
      tokenType: token.token_type ?? 'Bearer',
      scope: token.scope ?? 'mcp:tools',
      expiresAt: Date.now() + expiresIn * 1000,
      clientId,
      obtainedAt: Date.now(),
    };

    await saveToken(stored);
    log(`Token saved to ${tokenPath()} (mode 0600).`);
    return { token: stored, tokenEndpointEncoding: encoding };
  } finally {
    callback.close();
  }
}
