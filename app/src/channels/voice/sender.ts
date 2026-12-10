import type { LinkChannel, UserId } from "../../model/types";
import type {
  ChannelApprovalPrompt,
  ChannelHandoffPrompt,
  ChannelSendOptions,
  ChannelSender,
  OutboundCallRequest,
  OutboundCallResult,
} from "../Channel";
import type { VoiceProvider } from "./VoiceProvider";

/** How the phone sender reaches a user: their live call, or their verified number. */
export interface VoiceSenderOptions {
  /** The control URL of this user's live call, if they are on one. */
  getControlUrl?: (userId: UserId) => string | undefined | Promise<string | undefined>;
  /** The user's verified number; a call-back for a user with none is not placed. */
  phoneOf: (userId: UserId) => Promise<string | null>;
}

/** Where a link went, as the assistant says it: Telegram unless it went by email, or the panel screen when neither. */
function linkPlace(sentTo: LinkChannel | undefined): string {
  return sentTo === "email" ? "email" : sentTo === "telegram" ? "Telegram" : "Telegram or screen";
}

/**
 * The outbox's phone `ChannelSender`, on any voice provider: messages are spoken into the user's
 * live call, and call-backs ring their verified number with the request and its answer.
 */
export function createVoiceSender(provider: VoiceProvider, opts: VoiceSenderOptions): ChannelSender {
  async function speakTo(userId: UserId, content: string): Promise<void> {
    const controlUrl = await opts.getControlUrl?.(userId);
    if (!controlUrl) throw new Error(`No active ${provider.name} call for this user`);
    await provider.speak(controlUrl, content);
  }

  return {
    channel: "phone",

    isConfigured(): boolean {
      return Boolean(opts.getControlUrl) || provider.canCall();
    },

    async sendText(text: string, sendOpts: ChannelSendOptions): Promise<void> {
      await speakTo(sendOpts.userId, text);
    },

    async sendApprovalRequest(prompt: ChannelApprovalPrompt): Promise<void> {
      const msg =
        prompt.level === "one_tap"
          ? `The browser is ready for the next step: ${prompt.summary}. Ask the caller whether to go ahead, then call decide with their answer.`
          : `A security-sensitive step requires the caller's approval page: ${prompt.summary}. Tell the caller "I sent the approval link to your ${linkPlace(prompt.linksSentTo)}"; never read the link.`;
      await speakTo(prompt.userId, msg);
    },

    async sendHandoffRequest(prompt: ChannelHandoffPrompt): Promise<void> {
      await speakTo(
        prompt.userId,
        `The website needs the caller's verification: ${prompt.reason}. Tell the caller "I sent the Verification Portal link to your ${linkPlace(prompt.linksSentTo)}"; never read the link. They open it to complete login, MFA, or bot check, then tap Resume or tell you when done.`
      );
    },

    async placeOutboundCall(req: OutboundCallRequest): Promise<OutboundCallResult> {
      if (!provider.canCall()) {
        return { placed: false, error: `${provider.name === "openai_live" ? "OpenAI Live" : "Vapi"} outbound calling is not configured` };
      }
      const number = await opts.phoneOf(req.userId);
      if (!number) return { placed: false, error: "This user has no verified phone number" };
      return provider.placeOutboundCall({
        number,
        text: req.text,
        ...(req.callback ? { callback: req.callback } : {}),
      });
    },
  };
}
