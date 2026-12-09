import type { TelegramChats } from "../../src/channels/telegram";
import type { VapiCaller, VapiDeps } from "../../src/channels/vapi";
import type { Runner } from "../../src/runner/Runner";

/** One chat linked to one runner. Every other chat is a stranger, and gets the stranger reply each time. */
export function singleChat(chatId: string, runner: Runner): TelegramChats {
  return {
    runnerFor: async (id) => (id === chatId ? runner : null),
    link: async () => "invalid",
    stranger: async () => true,
    invite: async (id) => (id === chatId ? { kind: "refused", reason: "No invites in this fake." } : null),
  };
}

/** Every call acts for this caller, whatever its number. */
export function anyCaller(caller: Omit<Extract<VapiCaller, { kind: "user" }>, "kind">): VapiDeps["callerOf"] {
  return async () => ({ kind: "user", ...caller });
}
