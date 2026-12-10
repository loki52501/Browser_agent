import type { MailAdapter, MailMessage } from "../../src/adapters/mail/Mail";

/** Recorded outbound verification email entry. */
export interface SentMailRecord {
  to: string;
  code: string;
  summary: string;
}

/** In-memory `MailAdapter` recording sent verification codes and other messages. */
export class FakeMail implements MailAdapter {
  public readonly sent: SentMailRecord[] = [];
  public readonly messages: MailMessage[] = [];
  private configured: boolean;
  private nextError: Error | null = null;

  constructor(configured = true) {
    this.configured = configured;
  }

  setConfigured(configured: boolean): void {
    this.configured = configured;
  }

  failNext(error = new Error("Simulated mail delivery failure")): void {
    this.nextError = error;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  async send(message: MailMessage): Promise<void> {
    this.check();
    this.messages.push(message);
  }

  async sendCode(to: string, code: string, summary: string): Promise<void> {
    this.check();
    this.sent.push({ to, code, summary });
  }

  private check(): void {
    if (!this.configured) {
      throw new Error("FakeMail: mail adapter is not configured");
    }
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }
  }
}
