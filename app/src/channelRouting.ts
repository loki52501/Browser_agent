/**
 * Which harness a phone call or a Telegram chat reaches. The number calling (or called back) and
 * the chat id are the boundaries: each is parsed into a UserId here, and nothing past this point
 * acts for anyone else.
 */
import type { ChannelAccounts } from "./accounts/channels";
import type { InviteLinks } from "./accounts/invites";
import type { PhoneLine } from "./harness";
import type { UserId } from "./model/accounts";
import type { Runner } from "./runner/Runner";
import type { TelegramChats } from "./channels/telegram";
import { CODE_CALL_REPLY, UNKNOWN_CALLER_REPLY, UNKNOWN_CALLER_TEXT, type VapiCaller, type VapiCallRef } from "./channels/vapi";

type HarnessOf = (userId: UserId) => Promise<{ runner: Runner; phone: PhoneLine }>;
type Directory = Pick<ChannelAccounts, "isCodeCall" | "userOfCaller" | "strangerCall" | "userOfChat" | "linkTelegram" | "strangerChat">;

/**
 * The user a call acts for: the verified number on the other end. A call the app placed to read
 * a code acts for no one. An unknown or unverified number hears that it needs an invite, is
 * audited once, and is hung up on.
 */
export function phoneCallers(directory: Directory, harnessOf: HarnessOf): (call: VapiCallRef) => Promise<VapiCaller> {
  return async (call) => {
    if (call.id && (await directory.isCodeCall(call.id))) return { kind: "refused", reply: CODE_CALL_REPLY };
    const userId = call.number ? await directory.userOfCaller(call.number) : null;
    if (!userId) {
      await directory.strangerCall(call.id ?? "", call.number ?? null);
      return { kind: "refused", reply: UNKNOWN_CALLER_REPLY, hangUpWith: UNKNOWN_CALLER_TEXT };
    }
    return (await harnessOf(userId)).phone.caller;
  };
}

/**
 * A linked chat reaches its user's runner; `/link` and strangers go to the directory. `/invite`
 * acts for the chat's user, and its link goes to that user's own chat or email.
 */
export function telegramChats(directory: Directory, harnessOf: HarnessOf, invites: Pick<InviteLinks, "send">): TelegramChats {
  return {
    runnerFor: async (chatId) => {
      const userId = await directory.userOfChat(chatId);
      return userId ? (await harnessOf(userId)).runner : null;
    },
    link: (chatId, code) => directory.linkTelegram(chatId, code),
    stranger: (chatId) => directory.strangerChat(chatId),
    invite: async (chatId, ask) => {
      const userId = await directory.userOfChat(chatId);
      return userId ? invites.send(userId, ask, "telegram", { ip: null, userAgent: `telegram:${chatId}` }) : null;
    },
  };
}
