import { WhatsAppClient } from '@kapso/whatsapp-cloud-api';

/**
 * Sending messages, behind an interface.
 *
 * The interface exists for the 24-hour rule: inside the service window a
 * `KapsoSender` may say anything; outside it, proactive pings must be approved
 * UTILITY templates. `TemplateSender` lands with the trigger engine — putting
 * the seam in now is what makes that a new implementation instead of a
 * rewrite.
 *
 * Senders take a **phone number**, and they are the only consumers of one.
 * The router unseals it at the call site; everything upstream holds the hash.
 */

export interface SendReceipt {
  /** Provider message id, for delivery tracking. */
  providerId?: string | undefined;
}

export interface WhatsAppButton {
  id: string;
  /** Meta caps reply-button titles at 20 characters. */
  title: string;
}

export interface MessageSender {
  sendText(toPhone: string, body: string): Promise<SendReceipt>;
  sendButtons(toPhone: string, body: string, buttons: readonly WhatsAppButton[]): Promise<SendReceipt>;
}

export interface KapsoSenderOptions {
  apiKey: string;
  phoneNumberId: string;
  /** Kapso's Meta proxy. Overridable for tests. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Sandbox and production alike — Kapso's proxy in front of the Cloud API. */
export class KapsoSender implements MessageSender {
  private readonly client: WhatsAppClient;
  private readonly phoneNumberId: string;

  constructor(options: KapsoSenderOptions) {
    this.phoneNumberId = options.phoneNumberId;
    this.client = new WhatsAppClient({
      kapsoApiKey: options.apiKey,
      baseUrl: options.baseUrl ?? 'https://app.kapso.ai/api/meta/',
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  async sendText(toPhone: string, body: string): Promise<SendReceipt> {
    const response = await this.client.messages.sendText({
      phoneNumberId: this.phoneNumberId,
      to: bare(toPhone),
      body,
    });
    return receipt(response);
  }

  async sendButtons(
    toPhone: string,
    body: string,
    buttons: readonly WhatsAppButton[],
  ): Promise<SendReceipt> {
    const response = await this.client.messages.sendInteractiveButtons({
      phoneNumberId: this.phoneNumberId,
      to: bare(toPhone),
      bodyText: body,
      buttons: buttons.map((b) => ({ id: b.id, title: b.title.slice(0, 20) })),
    });
    return receipt(response);
  }
}

/** The Cloud API wants digits without the `+`; our canonical form carries one. */
function bare(phone: string): string {
  return phone.replace(/^\+/, '');
}

function receipt(response: { messages: Array<{ id?: string }> }): SendReceipt {
  const id = response.messages[0]?.id;
  return id !== undefined ? { providerId: id } : {};
}
