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

/**
 * One row of a WhatsApp list message.
 *
 * `description` is the second line under the title, and it is where the things
 * that make a choice decidable go — price, rating, how far. Without it a list
 * is three identical rows reading "Veg Fried Rice", which is what the plain
 * text version already was.
 */
export interface WhatsAppListRow {
  id: string;
  title: string;
  description?: string;
}

export interface MessageSender {
  sendText(toPhone: string, body: string): Promise<SendReceipt>;
  sendButtons(toPhone: string, body: string, buttons: readonly WhatsAppButton[]): Promise<SendReceipt>;
  /**
   * A tappable list, for choosing one of several. Buttons cap at three, which
   * is the reason a restaurant choice was being rendered as numbered text and
   * answered by typing "1" — a list holds ten and returns the row id, so the
   * reply is unambiguous instead of a number we have to interpret.
   */
  sendList(
    toPhone: string,
    body: string,
    buttonText: string,
    rows: readonly WhatsAppListRow[],
  ): Promise<SendReceipt>;
  /**
   * A message whose button opens a URL.
   *
   * This is how the household finishes an order: they review the basket here
   * and place it in Swiggy's own checkout. See `COPY.handoff` for why that is
   * the ending rather than a fallback.
   */
  sendCta(
    toPhone: string,
    body: string,
    displayText: string,
    url: string,
  ): Promise<SendReceipt>;
}

/**
 * A template send. Separate from `MessageSender` because the two are not
 * interchangeable: a template is a pre-approved skeleton with slots, not text.
 */
export interface TemplateSender {
  sendTemplate(
    toPhone: string,
    template: { name: string; languageCode: string; bodyParams?: readonly string[] },
  ): Promise<SendReceipt>;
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

  async sendList(
    toPhone: string,
    body: string,
    buttonText: string,
    rows: readonly WhatsAppListRow[],
  ): Promise<SendReceipt> {
    // Meta's limits, applied here rather than trusted upstream: ten rows, and
    // 24/72 characters for a row's title/description. Exceeding any of them
    // rejects the whole message, so a long restaurant name must truncate rather
    // than lose the send.
    const response = await this.client.messages.sendInteractiveList({
      phoneNumberId: this.phoneNumberId,
      to: bare(toPhone),
      bodyText: body.slice(0, 1_024),
      buttonText: buttonText.slice(0, 20),
      sections: [
        {
          rows: rows.slice(0, 10).map((row) => ({
            id: row.id.slice(0, 200),
            title: row.title.slice(0, 24),
            ...(row.description ? { description: row.description.slice(0, 72) } : {}),
          })),
        },
      ],
    });
    return receipt(response);
  }

  async sendCta(
    toPhone: string,
    body: string,
    displayText: string,
    url: string,
  ): Promise<SendReceipt> {
    const response = await this.client.messages.sendInteractiveCtaUrl({
      phoneNumberId: this.phoneNumberId,
      to: bare(toPhone),
      bodyText: body.slice(0, 1_024),
      parameters: { displayText: displayText.slice(0, 20), url },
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

/** Kapso's template send. Same client, different Meta endpoint semantics. */
export class KapsoTemplateSender implements TemplateSender {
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

  async sendTemplate(
    toPhone: string,
    template: { name: string; languageCode: string; bodyParams?: readonly string[] },
  ): Promise<SendReceipt> {
    const response = await this.client.messages.sendTemplate({
      phoneNumberId: this.phoneNumberId,
      to: bare(toPhone),
      template: {
        name: template.name,
        language: { code: template.languageCode },
        ...(template.bodyParams && template.bodyParams.length > 0
          ? {
              components: [
                {
                  type: 'body',
                  parameters: template.bodyParams.map((text) => ({ type: 'text', text })),
                },
              ],
            }
          : {}),
      },
    });
    return receipt(response);
  }
}

/**
 * How a proactive message gets out, given Meta's 24-hour rule.
 *
 * Inside the service window — within 24h of the household's last inbound
 * message — we may say anything, including a confirmation card with buttons.
 * Outside it, only an approved UTILITY template may be sent, and **a template
 * cannot carry reply buttons unless the approved template itself declares
 * them**. That constraint is the reason this class exists rather than a
 * `sendText` that quietly swaps transports.
 *
 * So outside the window a trigger does not propose. It sends a template that
 * invites a reply, and the reply reopens the window — at which point the
 * ordinary card path runs with fresh prices. That is not a workaround; a
 * proposal minted at 6am and tapped at noon would have expired anyway, and
 * re-reading the cart at the moment of interest is what the gate wants.
 */
export type NotifyOutcome =
  /** Card sent with buttons. The user can confirm right now. */
  | { kind: 'delivered'; receipt: SendReceipt }
  /** Template sent. No proposal exists; the user must reply first. */
  | { kind: 'nudged'; receipt: SendReceipt }
  /** Outside the window and no template configured. Nothing was sent. */
  | { kind: 'suppressed'; reason: string };

export interface ServiceWindowSenderOptions {
  sender: MessageSender;
  templates?: TemplateSender | undefined;
  /**
   * The approved UTILITY template used to reopen a conversation. Absent until
   * one is approved — in which case out-of-window triggers are suppressed
   * rather than sent as free-form text, which Meta would reject anyway.
   */
  nudgeTemplate?: { name: string; languageCode: string } | undefined;
}

export class ServiceWindowSender {
  constructor(private readonly options: ServiceWindowSenderOptions) {}

  /**
   * @param inWindow whether the household has messaged us in the last 24h.
   *   Passed in rather than looked up so this stays free of the store.
   */
  async notify(
    toPhone: string,
    inWindow: boolean,
    message: { body: string; buttons?: readonly WhatsAppButton[]; templateParams?: readonly string[] },
  ): Promise<NotifyOutcome> {
    if (inWindow) {
      const receipt =
        message.buttons && message.buttons.length > 0
          ? await this.options.sender.sendButtons(toPhone, message.body, message.buttons)
          : await this.options.sender.sendText(toPhone, message.body);
      return { kind: 'delivered', receipt };
    }

    const { templates, nudgeTemplate } = this.options;
    if (!templates || !nudgeTemplate) {
      return {
        kind: 'suppressed',
        reason:
          'outside the 24-hour window and no approved UTILITY template is configured; ' +
          'a free-form send here would be rejected by Meta',
      };
    }

    const receipt = await templates.sendTemplate(toPhone, {
      name: nudgeTemplate.name,
      languageCode: nudgeTemplate.languageCode,
      ...(message.templateParams ? { bodyParams: message.templateParams } : {}),
    });
    return { kind: 'nudged', receipt };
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
