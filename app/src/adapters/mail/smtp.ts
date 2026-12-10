import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import type { MailAdapter, MailMessage } from "./Mail";

/** Configuration options for {@link SmtpMailAdapter}. */
export interface SmtpMailConfig {
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from?: string;
}

/**
 * Fallback mail adapter used when SMTP credentials are not configured.
 */
export class NoopMailAdapter implements MailAdapter {
  isConfigured(): boolean {
    return false;
  }

  async send(_message: MailMessage): Promise<void> {
    throw new Error("Mail adapter is not configured");
  }

  async sendCode(_to: string, _code: string, _summary: string): Promise<void> {
    throw new Error("Mail adapter is not configured");
  }
}

/**
 * Nodemailer-backed SMTP mail adapter for sending single-use approval fallback codes.
 */
export class SmtpMailAdapter implements MailAdapter {
  private readonly host: string | undefined;
  private readonly from: string | undefined;
  private readonly transporter: Transporter | null;

  constructor(config: SmtpMailConfig) {
    const host = config.host?.trim();
    const from = config.from?.trim();
    this.host = host || undefined;
    this.from = from || undefined;

    if (this.host && this.from) {
      const user = config.user?.trim();
      const pass = config.pass;
      this.transporter = nodemailer.createTransport({
        host: this.host,
        port: config.port ?? 587,
        secure: config.secure ?? false,
        ...(user && pass ? { auth: { user, pass } } : {}),
      });
    } else {
      this.transporter = null;
    }
  }

  isConfigured(): boolean {
    return this.transporter !== null && Boolean(this.host && this.from);
  }

  async send(message: MailMessage): Promise<void> {
    if (!this.isConfigured() || !this.transporter || !this.from) {
      throw new Error("SMTP mail adapter is not configured");
    }
    const recipient = message.to.trim();
    if (!recipient) {
      throw new Error("Recipient email address is required");
    }
    await this.transporter.sendMail({ from: this.from, to: recipient, subject: message.subject, text: message.text });
  }

  async sendCode(to: string, code: string, summary: string): Promise<void> {
    await this.send({
      to,
      subject: "Agent Approval Verification Code",
      text: [
        `Verification code: ${code}`,
        "",
        `Action: ${summary}`,
        "",
        "This single-use code expires shortly. If you did not request this approval, deny the request immediately.",
      ].join("\n"),
    });
  }
}
