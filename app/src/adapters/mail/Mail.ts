/** Outbound email payload. */
export type MailMessage = {
  to: string;
  subject: string;
  text: string;
};

/** Email delivery adapter for fallback approval verification codes. */
export interface MailAdapter {
  isConfigured(): boolean;
  sendCode(to: string, code: string, summary: string): Promise<void>;
}
