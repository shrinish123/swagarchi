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
 * Parse a verified `whatsapp.message.received` payload.
 *
 * Returns undefined for anything that is not an inbound text or button reply —
 * statuses, media, reactions. Ignoring is the correct handling: an
 * unrecognised event acked with a 200 stays ignored, while an error would
 * make Kapso redeliver it forever.
 */
export function parseInbound(event: string | undefined, payload: unknown): InboundMessage | undefined {
  if (event !== MESSAGE_RECEIVED_EVENT) return undefined;
  const message = record(record(payload)?.['message']);
  if (!message) return undefined;

  // Kapso echoes our own outbound sends on the same event stream.
  const kapso = record(message['kapso']);
  if (kapso && kapso['direction'] !== 'inbound') return undefined;

  const providerId = message['id'];
  const from = message['from'];
  if (typeof providerId !== 'string' || typeof from !== 'string') return undefined;

  if (message['type'] === 'text') {
    const body = record(message['text'])?.['body'];
    if (typeof body !== 'string' || body.trim().length === 0) return undefined;
    return { kind: 'text', providerId, from, text: body };
  }

  if (message['type'] === 'interactive') {
    const reply = record(record(message['interactive'])?.['button_reply']);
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

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
