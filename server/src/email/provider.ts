export interface EmailAddress {
  email: string;
  name?: string;
}

export interface EmailMessage {
  template?: EmailTemplate;
  sender: EmailAddress;
  recipient: EmailAddress;
  subject: string;
  html: string;
  text: string;
}

export type EmailTemplate =
  | { kind: 'otp'; otp: string }
  | { kind: 'invitation'; inviterName: string; projectName: string; role: 'admin' | 'member'; url: string }
  | { kind: 'notification'; type: 'task_assigned' | 'task_due_soon' | 'task_overdue' | 'sprint_ending_soon'; url: string };

export interface EmailProvider {
  send(message: Readonly<EmailMessage>, signal: AbortSignal): Promise<void>;
}

export class EmailDeliveryError extends Error {
  constructor(readonly outcome: 'temporary' | 'permanent' | 'unknown') {
    super('Email delivery could not be confirmed.');
    this.name = 'EmailDeliveryError';
  }
}

export class MockEmailProvider implements EmailProvider {
  readonly #messages: EmailMessage[] = [];

  constructor(private readonly deliver?: EmailProvider['send']) {}

  get messages(): readonly EmailMessage[] {
    return structuredClone(this.#messages);
  }

  async send(message: Readonly<EmailMessage>, signal: AbortSignal) {
    if (this.#messages.length === 100) this.#messages.shift();
    this.#messages.push(structuredClone(message));
    await this.deliver?.(message, signal);
  }
}

export class BrevoEmailProvider implements EmailProvider {
  constructor(private readonly apiKey: string, private readonly request: typeof fetch = fetch) {}

  async send(message: Readonly<EmailMessage>, signal: AbortSignal) {
    const response = await this.request('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: message.sender, to: [message.recipient], subject: message.subject,
        htmlContent: message.html, textContent: message.text,
      }),
    }).catch(() => { throw new EmailDeliveryError('unknown'); });
    if (response.status !== 201) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 429) throw new EmailDeliveryError('temporary');
      if (response.status >= 400 && response.status < 500 && response.status !== 408) {
        throw new EmailDeliveryError('permanent');
      }
      throw new EmailDeliveryError('unknown');
    }
    const body: unknown = await response.json().catch(() => undefined);
    if (!body || typeof body !== 'object' || !('messageId' in body) ||
        typeof body.messageId !== 'string' || !body.messageId.trim()) throw new EmailDeliveryError('unknown');
  }
}

export class EmailService {
  constructor(private readonly provider: EmailProvider, private readonly timeoutMs: number) {}

  async send(message: EmailMessage) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new EmailDeliveryError('unknown'));
            controller.abort();
          }, this.timeoutMs);
        }),
        this.provider.send(message, controller.signal),
      ]);
    } catch (error) {
      throw error instanceof EmailDeliveryError ? error : new EmailDeliveryError('unknown');
    } finally { clearTimeout(timer); }
  }
}
