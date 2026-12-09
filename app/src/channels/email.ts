import type { UserId } from "../model/types";
import type { ChannelApprovalPrompt, ChannelHandoffPrompt, ChannelSendOptions, ChannelSender } from "./Channel";

/** Options for the outbound email `ChannelSender`. */
export interface EmailSenderOptions {
  /** Sends one plain-text email; absent when no mail server is set up. */
  send?: (message: { to: string; subject: string; text: string }) => Promise<void>;
  /** The user's confirmed address; a message for a user with none is not sent. */
  addressOf: (userId: UserId) => Promise<string | null>;
}

/**
 * Email as an outbox channel: approval and verification links for a user whom Telegram does not
 * reach, sent to their own confirmed address only. No task starts from email.
 */
export function createEmailSender(opts: EmailSenderOptions): ChannelSender {
  async function deliver(userId: UserId, subject: string, text: string): Promise<void> {
    if (!opts.send) throw new Error("Email sender is not configured");
    const to = await opts.addressOf(userId);
    if (!to) throw new Error("This user has no confirmed email address");
    await opts.send({ to, subject, text });
  }

  return {
    channel: "email",

    isConfigured(): boolean {
      return Boolean(opts.send);
    },

    async sendText(text: string, sendOpts: ChannelSendOptions): Promise<void> {
      await deliver(sendOpts.userId, "A message from your agent", text);
    },

    async sendApprovalRequest(prompt: ChannelApprovalPrompt): Promise<void> {
      const lines = [`Your agent needs your approval: ${prompt.summary}`];
      if (prompt.approvalUrl) lines.push("", "Approve or cancel here:", prompt.approvalUrl);
      lines.push("", "If you did not ask your agent for this, cancel it.");
      await deliver(prompt.userId, "Approval needed", lines.join("\n"));
    },

    async sendHandoffRequest(prompt: ChannelHandoffPrompt): Promise<void> {
      await deliver(
        prompt.userId,
        "Verification needed",
        [
          `A website needs you: ${prompt.reason}`,
          "",
          "Open the Verification Portal, complete the login, code or bot check, then tap Resume:",
          prompt.portalUrl,
        ].join("\n"),
      );
    },
  };
}
