import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The webhook edge: verify, then parse, then and only then believe.
 *
 * Kapso signs every delivery with HMAC-SHA256 over the **raw body** and puts
 * the hex digest in `X-Webhook-Signature`, with the event name in
 * `X-Webhook-Event`. Verification runs against the raw bytes — parsing first
 * and re-serialising would verify our formatting, not their payload.
 */

export const SIGNATURE_HEADER = 'x-webhook-signature';
export const EVENT_HEADER = 'x-webhook-event';
export const MESSAGE_RECEIVED_EVENT = 'whatsapp.message.received';

export function verifySignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(signatureHeader, 'hex');
  } catch {
    return false;
  }
  // timingSafeEqual throws on length mismatch, so guard — and the guard leaks
  // only the length, which the attacker already knows (it is the digest size).
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** What the router consumes. Everything else in the payload is dropped here. */
export type InboundMessage =
  | { kind: 'text'; providerId: string; from: string; text: string }
  | { kind: 'button'; providerId: string; from: string; buttonId: string; buttonTitle: string };

/**
 * Parse a verified `whatsapp.message.received` delivery into inbound messages.
 *
 * Returns a list, not one message, because **buffering is a per-webhook setting
 * we do not control**. With it on — which is Kapso's default — a delivery is a
 * batch envelope holding up to `max_buffer_size` messages collected over the
 * buffer window, and the single-message shape never arrives at all. Both are
 * handled here rather than at the caller, so the batch case cannot be the one
 * nobody remembers to test.
 *
 * Empty list for anything that is not an inbound text or button reply —
 * statuses, media, reactions. Ignoring is the correct handling: an unrecognised
 * event acked with a 200 stays ignored, while an error would make Kapso
 * redeliver it forever.
 */
export function parseInbound(event: string | undefined, payload: unknown): InboundMessage[] {
  if (event !== MESSAGE_RECEIVED_EVENT) return [];
  const root = record(payload);
  if (!root) return [];

  // Batch envelope: {type, batch: true, data: [...], batch_info}. Each item has
  // the same shape as an unbuffered delivery, so unwrap and reuse one parser.
  const batched = root['batch'] === true ? root['data'] : undefined;
  const items = Array.isArray(batched) ? batched : [root];

  const parsed: InboundMessage[] = [];
  for (const item of items) {
    const one = parseOne(record(item));
    if (one) parsed.push(one);
  }
  return parsed;
}

function parseOne(item: Record<string, unknown> | undefined): InboundMessage | undefined {
  const message = record(item?.['message']);
  if (!message) return undefined;

  // Kapso echoes our own outbound sends on the same event stream.
  const kapso = record(message['kapso']);
  if (kapso && kapso['direction'] !== 'inbound') return undefined;

  const providerId = message['id'];
  if (typeof providerId !== 'string') return undefined;

  const from = senderOf(message, kapso, record(item?.['conversation']));
  if (from === undefined) return undefined;

  if (message['type'] === 'text') {
    const body = record(message['text'])?.['body'];
    if (typeof body !== 'string' || body.trim().length === 0) return undefined;
    return { kind: 'text', providerId, from, text: body };
  }

  if (message['type'] === 'interactive') {
    // A tapped **list row** comes back as `list_reply`, not `button_reply`.
    //
    // They arrive on the same `interactive` message and carry the same
    // `{id, title}`, so reading only one of them drops the other in complete
    // silence: the household taps their address, nothing happens, and the
    // conversation sits on the same question for ever. Which is precisely what
    // it did — the list rendered correctly, the tap went nowhere.
    const interactive = record(message['interactive']);
    const reply =
      record(interactive?.['button_reply']) ?? record(interactive?.['list_reply']);
    const id = reply?.['id'];
    const title = reply?.['title'];
    if (typeof id !== 'string') return undefined;
    return {
      kind: 'button',
      providerId,
      from,
      buttonId: id,
      buttonTitle: typeof title === 'string' ? title : '',
    };
  }

  return undefined;
}

/**
 * Who sent it, from whichever field carries it this time.
 *
 * Kapso's own docs say not to assume `from` is present, and it is absent from
 * every batched message — the number sits on `message.kapso` or `conversation`
 * instead. Requiring `from` alone drops the entire buffered path on the floor.
 *
 * Normalised to bare digits, because these fields disagree about the leading
 * `+` (`"16315551181"` on one, `"+15551234567"` on another) and the router
 * hashes this string into an identity. Two spellings of one household is two
 * households.
 */
function senderOf(
  message: Record<string, unknown>,
  kapso: Record<string, unknown> | undefined,
  conversation: Record<string, unknown> | undefined,
): string | undefined {
  for (const candidate of [
    message['from'],
    kapso?.['phone_number'],
    conversation?.['phone_number'],
  ]) {
    if (typeof candidate !== 'string') continue;
    const digits = candidate.replace(/[^0-9]/g, '');
    if (digits.length > 0) return digits;
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
