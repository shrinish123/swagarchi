import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Reading a page somebody pasted into a chat.
 *
 * This is the only place in the product where a stranger's text decides what
 * our server connects to, which makes it the only place with a server-side
 * request forgery problem. The threat is not hypothetical for a process like
 * this one: it holds a Swiggy bearer token, and it may be running somewhere
 * with a cloud metadata endpoint on a link-local address.
 *
 * So the guards are:
 *
 *   - **http and https only.** No `file:`, no `gopher:`, no `data:`.
 *   - **The resolved address must be public.** Loopback, private ranges,
 *     link-local (including 169.254.169.254), unique-local v6 and the v4
 *     ranges mapped into v6 are all refused. Checking the hostname string is
 *     not enough — `localtest.me` resolves to 127.0.0.1.
 *   - **Redirects followed by hand, revalidating every hop.** A public URL
 *     that 302s to the metadata endpoint defeats a resolve-then-fetch check,
 *     so each target is guarded exactly as the pasted URL was, and the chain
 *     is capped.
 *   - **Byte cap and timeout**, so a hostile or merely enormous page cannot
 *     exhaust the process.
 *
 * Known limitation, stated rather than papered over: between the DNS check and
 * the connection there is a window in which a hostile resolver could return a
 * different address (DNS rebinding). Closing it properly means connecting to
 * the validated IP with the Host header preserved, which `fetch` will not do.
 * For a single-household food agent this is proportionate; a multi-tenant
 * deployment should put an egress proxy in front instead.
 */

export interface FetchPageOptions {
  /** Hard ceiling on the response body. Recipes are text; this is generous. */
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Injected for tests. Defaults to a real DNS lookup. */
  resolve?: (hostname: string) => Promise<string[]>;
}

export type FetchPageResult =
  | { ok: true; text: string; finalUrl: string; truncated: boolean }
  | { ok: false; reason: string };

const DEFAULT_MAX_BYTES = 512 * 1024;
/** Enough for the ordinary shortener/canonicalisation chain, not enough to loop. */
const MAX_REDIRECTS = 4;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT_MS = 8_000;

/** True for anything that is not routable on the public internet. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateV4(address);
  if (version === 6) return isPrivateV6(address);
  // Not an IP literal at all — treat as unsafe rather than guessing.
  return true;
}

function isPrivateV4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 and 192.0.2.0/24
  if (a >= 224) return true; // multicast and reserved
  return false;
}

function isPrivateV6(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe80')) return true; // link-local
  if (/^f[cd]/.test(lower)) return true; // unique-local
  // v4-mapped and v4-compatible forms carry a v4 address we must re-check.
  const mapped = /(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped?.[1]) return isPrivateV4(mapped[1]);
  return false;
}

/**
 * Everything that must be true before we connect to a URL — scheme, then the
 * addresses it resolves to.
 *
 * Returns a refusal reason, or undefined to proceed. Pulled out of `fetchPage`
 * so that a redirect target gets exactly the same treatment as a pasted link;
 * a check that only ran on the first URL would be worth very little.
 */
async function guardUrl(
  url: URL,
  resolve: (hostname: string) => Promise<string[]>,
): Promise<string | undefined> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `${url.protocol} links are not supported`;
  }

  let addresses: string[];
  try {
    // An IP literal in the URL never reaches DNS, so check it directly.
    addresses = isIP(url.hostname) ? [url.hostname] : await resolve(url.hostname);
  } catch {
    return 'could not look up that address';
  }

  if (addresses.length === 0) return 'could not look up that address';
  // Every resolved address must be public — one private answer is enough to
  // refuse, because we do not control which the connection would pick.
  if (addresses.some(isPrivateAddress)) {
    return 'that link points somewhere on a private network';
  }
  return undefined;
}

export async function fetchPage(
  rawUrl: string,
  options: FetchPageOptions = {},
): Promise<FetchPageResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'that does not look like a link' };
  }

  const resolver =
    options.resolve ??
    (async (hostname: string) => {
      const records = await lookup(hostname, { all: true });
      return records.map((record) => record.address);
    });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const doFetch = options.fetchImpl ?? fetch;
    let response: Response;

    // Redirects are followed by hand, revalidating every hop.
    //
    // These used to be refused outright, on the grounds that a public URL which
    // 302s to the metadata endpoint defeats a resolve-then-fetch check and that
    // refusing was simpler than checking each hop. Simpler, but it also refused
    // the ordinary case: a reel shared out of the Instagram app arrives as
    // `instagram.com/...`, which 301s to `www.`, so the common link failed while
    // the guard was doing nothing for us.
    //
    // Checking each hop keeps the protection and drops the false refusal. The
    // guard below runs against the *redirect target*, not just the pasted URL,
    // so a hop to a private address is refused exactly as a pasted one would be.
    for (let hop = 0; ; hop += 1) {
      const refusal = await guardUrl(url, resolver);
      if (refusal) return { ok: false, reason: refusal };

      response = await doFetch(url.toString(), {
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'text/html,text/plain;q=0.9', 'user-agent': 'Bawarchi/0.1' },
      });

      const location = REDIRECT_CODES.has(response.status)
        ? response.headers.get('location')
        : null;
      if (!location) break;

      if (hop >= MAX_REDIRECTS) {
        return { ok: false, reason: 'that link redirects too many times' };
      }
      try {
        // Resolved against the current URL, since a Location may be relative.
        url = new URL(location, url);
      } catch {
        return { ok: false, reason: 'that link redirects somewhere unreadable' };
      }
    }

    if (!response.ok) {
      return { ok: false, reason: `the page returned ${response.status}` };
    }

    const type = response.headers.get('content-type') ?? '';
    if (type && !/text\/(html|plain)|application\/(xhtml|json)/.test(type)) {
      return { ok: false, reason: `that link is ${type.split(';')[0]}, not a page I can read` };
    }

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const raw = await readCapped(response, maxBytes);

    // Social pages keep the thing we came for in the head, not the body: a reel
    // or a short shows a login wall to anyone not signed in, while `og:description`
    // still carries the caption — which for a recipe reel is the recipe. Stripping
    // markup alone reads the wall and misses it entirely.
    //
    // Prepended rather than substituted, because on an ordinary recipe page the
    // same tag is a one-line blurb and the body is the real content. Cheap either
    // way: it sits in the head, so the byte cap never cuts it off.
    const social = socialText(raw.text);
    const body = stripMarkup(raw.text);

    return {
      ok: true,
      text: social ? `${social}\n\n${body}` : body,
      finalUrl: url.toString(), // the URL we ended on, after any redirects
      truncated: raw.truncated,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, reason: 'that page took too long to load' };
    }
    // `redirect: 'error'` lands here — worth naming, since a redirecting link
    // is a normal thing for a person to paste.
    return { ok: false, reason: 'could not read that page (it may redirect elsewhere)' };
  } finally {
    clearTimeout(timer);
  }
}

/** Read at most `maxBytes`, without buffering a hostile response in full. */
async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const body: ReadableStream<Uint8Array> | null = response.body;
  if (!body) return { text: '', truncated: false };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  for (;;) {
    // Annotated locally: the stream types resolve differently depending on
    // which DOM libs are in scope, and this file must compile the same way in
    // the package build and in the workspace typecheck.
    const result = (await reader.read()) as { done: boolean; value?: Uint8Array };
    if (result.done) break;
    const value = result.value;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(value.slice(0, value.byteLength - (total - maxBytes)));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }

  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

/**
 * HTML to something a model can read.
 *
 * Not a parser and not trying to be — script and style go, tags go, entities
 * that matter come back, whitespace collapses. Recipe sites are mostly
 * boilerplate either way, and the model is better at finding an ingredient list
 * in noisy text than we are at writing an extractor for every site.
 */
/**
 * The Open Graph title and description, when a page carries them.
 *
 * This is what makes a shared reel readable at all. Instagram, YouTube and the
 * rest serve a login wall or an empty app shell to a plain fetch, but they still
 * render `og:description` for link previews — and on a cooking reel that is the
 * caption, which is where the ingredients actually are.
 *
 * Returns undefined when the tags are missing or too short to be content, so an
 * ordinary page does not get a duplicated headline stapled to the top.
 */
export function socialText(html: string): string | undefined {
  const head = html.slice(0, 200_000);
  const title = metaContent(head, 'og:title');
  const description = metaContent(head, 'og:description');
  if (!description || description.length < 40) return undefined;
  return title ? `${title}\n\n${description}` : description;
}

function metaContent(html: string, property: string): string | undefined {
  // The delimiter is captured and matched again at the end, rather than using a
  // `[^"']*` class. A caption is written by a person and will contain an
  // apostrophe within the first sentence — "I'll", "mum's" — and a class that
  // excludes both quote characters stops there and silently returns half a
  // recipe. Half a recipe is worse than none, because it still looks like one.
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*?content=(["'])([\\s\\S]*?)\\1`, 'i'),
    new RegExp(`<meta[^>]+content=(["'])([\\s\\S]*?)\\1[^>]*?(?:property|name)=["']${property}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const value = pattern.exec(html)?.[2];
    if (value) return decodeEntities(value).trim();
  }
  return undefined;
}

/**
 * HTML entities back to text.
 *
 * Hex escapes matter as much as decimal here: the sites whose head we read for
 * captions emit `&#x2022;` and `&#x27;` freely, and leaving them raw puts
 * literal `&#x27;` in the middle of an ingredient line.
 */
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*(\d+);/g, (_, code: string) => safeCodePoint(Number(code)))
    .replace(/&#x0*([0-9a-f]+);/gi, (_, code: string) => safeCodePoint(parseInt(code, 16)))
    // Last, so a doubly-encoded `&amp;#39;` does not become a live entity that
    // an earlier rule would then decode.
    .replace(/&amp;/gi, '&');
}

function safeCodePoint(code: number): string {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

export function stripMarkup(html: string): string {
  return decodeEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    // Tag stripping leaves a space either side of every newline it created.
    // Collapsing them keeps ingredient lines flush left, which is how a model
    // reads them as a list rather than as prose.
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
