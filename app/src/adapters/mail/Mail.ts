/** Outbound email payload. */
export type MailMessage = {
  to: string;
  subject: string;
  text: string;
};

/** Email delivery: approval fallback codes, and links sent to a user's own confirmed address. */
export interface MailAdapter {
  isConfigured(): boolean;
  send(message: MailMessage): Promise<void>;
  sendCode(to: string, code: string, summary: string): Promise<void>;
}
