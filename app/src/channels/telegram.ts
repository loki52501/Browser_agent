import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { NO_CHANNEL_TAP, type ChannelEdge, type ChannelTap, type InviteAsk, type InviteSent, type TelegramLinkOutcome, type UserId } from "../model/types";
import type { Runner, SubmitMessageResult } from "../runner/Runner";
import type {
  ChannelApprovalPrompt,
  ChannelHandoffPrompt,
  ChannelSendOptions,
  ChannelSender,
} from "./Channel";

/** Inline keyboard button rendered under a Telegram message. */
export interface TelegramButton {
  text: string;
  data?: string;
  url?: string;
}

/** Minimal Telegram Bot API surface required by the Telegram channel adapter. */
export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number): Promise<unknown[]>;
  sendMessage(
    chatId: string,
    text: string,
    buttons?: TelegramButton[]
  ): Promise<{ message_id: number }>;
  answerCallbackQuery(id: string): Promise<void>;
  sendPhoto(chatId: string, filePath: string, caption: string): Promise<void>;
}

/** Who a chat is. A chat reaches the harness of the user who linked it, and no other. */
export interface TelegramChats {
  /** The runner of the user who linked this chat, or null for a chat no account has linked. */
  runnerFor(chatId: string): Promise<Runner | null>;
  /** `/link <code>` sent from this chat. */
  link(chatId: string, code: string): Promise<TelegramLinkOutcome>;
  /** Anything else from an unlinked chat: true when it gets its one short reply. */
  stranger(chatId: string): Promise<boolean>;
  /**
   * `/invite` from this chat: an invite for the chat's user, its link sent to their own Telegram
   * chat (this one) or email. Null for a chat no account has linked.
   */
  invite(chatId: string, ask: InviteAsk): Promise<InviteSent | null>;
}

export const INVITE_USAGE =
  "Usage: /invite <phone> [admin] [email], for example /invite +14155550123. The link comes to this chat, or to your email with 'email'.";

/**
 * `/invite +1 415 555 0123 admin email`: the words admin, member and email may follow the number
 * in any order; everything else is the number. Null when the message is not an /invite command.
 */
export function parseInviteCommand(text: string): InviteAsk | "usage" | null {
  const m = /^\/invite(?:@\w+)?(?:\s+(.*))?$/is.exec(text);
  if (!m) return null;
  const words = (m[1] ?? "").trim().split(/\s+/).filter(Boolean);
  const ask: InviteAsk = { phone: "" };
  while (words.length > 0) {
    const last = words[words.length - 1].toLowerCase();
    if (last === "admin" || last === "member") ask.role = last;
    else if (last === "email") ask.deliver = "email";
    else break;
    words.pop();
  }
  ask.phone = words.join("");
  return ask.phone ? ask : "usage";
}

function inviteReply(sent: InviteSent): string | null {
  if (sent.kind === "refused") return sent.reason;
  // On Telegram the link itself went to this chat as its own message.
  return sent.to === "email" ? `Sent the invite link for ${sent.phone} (${sent.role}) to your email. It works once, for 7 days.` : null;
}

/** Dependencies for handling a single inbound Telegram update. */
export interface TelegramUpdateDeps {
  api: TelegramApi;
  chats: TelegramChats;
  /** Times each update as a CATScan `channel.edge` (main.ts passes it). */
  tap?: ChannelTap;
}

/** The one reply an unlinked chat gets. */
export const STRANGER_CHAT_REPLY =
  "This bot is private. If you have an account, open your account page, get a link code and send it here as /link <code>.";

const LINK_REPLIES: Record<TelegramLinkOutcome, string> = {
  linked: "Linked. This chat now reaches your agent: send a task, say 'again' to replay, or 'stop' to cancel.",
  already_linked: "This chat is already linked to your account.",
  invalid: "That code did not work. Codes work once, for 10 minutes. Get a new one on your account page.",
  chat_taken: "This chat is linked to another account. Unlink it there first.",
  throttled: "Too many wrong codes from this chat. Wait a while, then try again.",
};

/** Dependencies for `startTelegram` polling loop. */
export interface StartTelegramDeps extends TelegramUpdateDeps {
  pollTimeoutSec?: number;
}

/** Options for constructing the outbound Telegram `ChannelSender`. */
export interface TelegramSenderOptions {
  api?: TelegramApi;
  /** The chat a user linked; a message for a user with none is not sent. */
  chatOf: (userId: UserId) => Promise<string | null>;
}

/**
 * Creates a `TelegramApi` client backed by the Telegram Bot HTTPS API.
 */
export function httpTelegramApi(token: string): TelegramApi {
  const endpoint = (method: string) =>
    `https://api.telegram.org/bot${token}/${method}`;

  async function postJson<T>(
    method: string,
    body: Record<string, unknown>
  ): Promise<T> {
    const res = await fetch(endpoint(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
      ok: boolean;
      result?: T;
      description?: string;
    };
    if (!res.ok || !data.ok) {
      throw new Error(
        `Telegram ${method} failed: ${data.description ?? res.statusText}`
      );
    }
    return data.result as T;
  }

  return {
    async getUpdates(offset: number, timeoutSec: number): Promise<unknown[]> {
      const result = await postJson<unknown[]>("getUpdates", {
        offset,
        timeout: timeoutSec,
      });
      return Array.isArray(result) ? result : [];
    },

    async sendMessage(
      chatId: string,
      text: string,
      buttons?: TelegramButton[]
    ): Promise<{ message_id: number }> {
      const body: Record<string, unknown> = { chat_id: chatId, text };
      if (buttons && buttons.length > 0) {
        body.reply_markup = {
          inline_keyboard: [
            buttons.map((b) =>
              b.url
                ? { text: b.text, url: b.url }
                : { text: b.text, callback_data: b.data ?? "" }
            ),
          ],
        };
      }
      const result = await postJson<{ message_id: number }>(
        "sendMessage",
        body
      );
      return { message_id: result.message_id };
    },

    async answerCallbackQuery(id: string): Promise<void> {
      await postJson<boolean>("answerCallbackQuery", {
        callback_query_id: id,
      });
    },

    async sendPhoto(
      chatId: string,
      filePath: string,
      caption: string
    ): Promise<void> {
      const bytes = readFileSync(filePath);
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", caption);
      form.append(
        "photo",
        new Blob([bytes], { type: "image/png" }),
        basename(filePath)
      );

      const res = await fetch(endpoint("sendPhoto"), {
        method: "POST",
        body: form,
      });
      const data = (await res.json()) as { ok: boolean; description?: string };
      if (!res.ok || !data.ok) {
        throw new Error(
          `Telegram sendPhoto failed: ${data.description ?? res.statusText}`
        );
      }
    },
  };
}

/** Formats a `Runner.submitMessage` outcome into an owner-facing Telegram reply. */
function formatSubmitResult(res: SubmitMessageResult): string {
  switch (res.action) {
    case "started_task":
      return "On it.";
    case "queued_task":
      return "Busy with another task — queued yours next.";
    case "injected_to_active":
      return "Got it — passed to the active task.";
    case "answered_question":
      return "Got it — resuming with your answer.";
    case "cancelled":
      return "Cancelled.";
    case "replayed_skill":
      return "On it.";
    case "rejected_secret":
      return res.reason;
    case "replied":
      return res.reply;
  }
}

/** Extracts an optional array of `TelegramButton` items from outbox metadata. */
function extractButtons(
  metadata: Record<string, unknown> | undefined
): TelegramButton[] | undefined {
  if (!metadata || !Array.isArray(metadata.buttons)) return undefined;
  const parsed: TelegramButton[] = [];
  for (const item of metadata.buttons) {
    if (!item || typeof item !== "object") continue;
    const btn = item as Record<string, unknown>;
    if (typeof btn.text !== "string") continue;
    parsed.push({
      text: btn.text,
      data: typeof btn.data === "string" ? btn.data : undefined,
      url: typeof btn.url === "string" ? btn.url : undefined,
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * Creates a `ChannelSender` for Telegram deliveries used by the outbox dispatcher.
 */
export function createTelegramSender(
  opts: TelegramSenderOptions
): ChannelSender {
  const { api, chatOf } = opts;

  /** The task's user's own chat: never another user's, and never a default. */
  async function chatFor(userId: UserId): Promise<{ api: TelegramApi; chatId: string }> {
    if (!api) {
      throw new Error("Telegram sender is not configured");
    }
    const chatId = await chatOf(userId);
    if (!chatId) {
      throw new Error("This user has not linked a Telegram chat");
    }
    return { api, chatId };
  }

  return {
    channel: "telegram",

    isConfigured(): boolean {
      return Boolean(api);
    },

    async sendText(text: string, sendOpts: ChannelSendOptions): Promise<void> {
      const { api: client, chatId } = await chatFor(sendOpts.userId);
      const meta = sendOpts.metadata;
      const screenshotPath =
        meta && typeof meta.screenshotPath === "string"
          ? meta.screenshotPath
          : undefined;
      const buttons = extractButtons(meta);

      let photoSent = false;
      if (screenshotPath && existsSync(screenshotPath)) {
        try {
          await client.sendPhoto(chatId, screenshotPath, text.slice(0, 1020));
          photoSent = true;
        } catch {
          photoSent = false;
        }
      }

      if (!photoSent) {
        await client.sendMessage(chatId, text, buttons);
      } else if (buttons && buttons.length > 0) {
        await client.sendMessage(chatId, "Actions:", buttons);
      }

      if (meta?.showRunAgain === true || meta?.runAgain === true) {
        await client.sendMessage(chatId, "Run that again?", [
          { text: "Run again", data: "again" },
        ]);
      }
    },

    async sendApprovalRequest(prompt: ChannelApprovalPrompt): Promise<void> {
      const { api: client, chatId } = await chatFor(prompt.userId);
      if (prompt.level === "one_tap") {
        await client.sendMessage(chatId, prompt.summary, [
          { text: "Approve", data: `approve:${prompt.approvalId}` },
          { text: "Cancel", data: `cancel:${prompt.approvalId}` },
        ]);
        return;
      }

      const url = prompt.approvalUrl;
      if (url && url.startsWith("https://")) {
        await client.sendMessage(chatId, prompt.summary, [
          { text: "Open Approval Page", url },
        ]);
        return;
      }

      const message = url
        ? `${prompt.summary}\n\nOpen Approval Page: ${url}`
        : prompt.summary;
      await client.sendMessage(chatId, message);
    },

    async sendHandoffRequest(prompt: ChannelHandoffPrompt): Promise<void> {
      const { api: client, chatId } = await chatFor(prompt.userId);
      const buttons: TelegramButton[] = [];
      if (prompt.portalUrl.startsWith("https://")) {
        buttons.push({
          text: "Open Verification Portal",
          url: prompt.portalUrl,
        });
      }
      buttons.push({
        text: "Resume Agent",
        data: `resume:${prompt.handoffId}`,
      });
      buttons.push({
        text: "Cancel",
        data: `cancel-handoff:${prompt.handoffId}`,
      });

      const message = [
        `Verification required: ${prompt.reason}`,
        `Portal: ${prompt.portalUrl}`,
        "Complete login, MFA, or bot check in the portal, then tap Resume.",
      ].join("\n\n");

      await client.sendMessage(chatId, message, buttons);
    },
  };
}

/**
 * Processes a single Telegram `getUpdates` payload: `/link` codes, then a linked chat's messages
 * and buttons to its user's `Runner`.
 */
export async function handleTelegramUpdate(
  update: Record<string, any>,
  deps: TelegramUpdateDeps
): Promise<void> {
  const type = update?.message ? "message" : update?.callback_query ? "callback" : "other";
  return (deps.tap ?? NO_CHANNEL_TAP)({ channel: "telegram", type }, (edge) => routeTelegramUpdate(update, deps, edge));
}

async function routeTelegramUpdate(
  update: Record<string, any>,
  deps: TelegramUpdateDeps,
  edge: ChannelEdge
): Promise<void> {
  const { api, chats } = deps;

  if (update?.message) {
    const rawChatId = update.message.chat?.id;
    if (rawChatId === undefined || rawChatId === null) return;
    const chatId = String(rawChatId);
    const text =
      typeof update.message.text === "string" ? update.message.text : "";
    const trimmed = text.trim();

    const link = /^\/link(?:@\w+)?\s+(\S.*)$/i.exec(trimmed);
    if (link) {
      edge.set({ routing: "link" });
      await api.sendMessage(chatId, LINK_REPLIES[await chats.link(chatId, link[1])]);
      return;
    }

    // Deterministic: an /invite never reaches the agent, so no web page can talk it into one.
    const invite = parseInviteCommand(trimmed);
    if (invite) {
      edge.set({ routing: "invite" });
      const sent = invite === "usage" ? undefined : await chats.invite(chatId, invite);
      if (sent === null) {
        if (await chats.stranger(chatId)) await api.sendMessage(chatId, STRANGER_CHAT_REPLY);
        return;
      }
      if (sent === undefined) {
        if (await chats.runnerFor(chatId)) await api.sendMessage(chatId, INVITE_USAGE);
        else if (await chats.stranger(chatId)) await api.sendMessage(chatId, STRANGER_CHAT_REPLY);
        return;
      }
      const reply = inviteReply(sent);
      if (reply) await api.sendMessage(chatId, reply);
      return;
    }

    const runner = await chats.runnerFor(chatId);
    edge.set({ linked: runner !== null });
    if (!runner) {
      if (await chats.stranger(chatId)) {
        await api.sendMessage(chatId, STRANGER_CHAT_REPLY);
      }
      return;
    }

    if (trimmed === "/start") {
      await api.sendMessage(
        chatId,
        "Ready. Send a task, say 'again' to replay, or 'stop' to cancel."
      );
      return;
    }

    if (!trimmed) return;

    const rawMsgId = update.message.message_id;
    const externalId =
      rawMsgId !== undefined && rawMsgId !== null
        ? String(rawMsgId)
        : undefined;

    const result = await runner.submitMessage({
      channel: "telegram",
      externalId,
      text: trimmed,
    });
    await api.sendMessage(chatId, formatSubmitResult(result));
    return;
  }

  if (update?.callback_query) {
    const cq = update.callback_query;
    const rawChatId = cq.message?.chat?.id;
    if (rawChatId === undefined || rawChatId === null) return;
    const chatId = String(rawChatId);

    // A button decides only for the chat's own user: their store finds no one else's approval.
    const runner = await chats.runnerFor(chatId);
    edge.set({ linked: runner !== null });
    if (!runner) {
      return;
    }

    const data = typeof cq.data === "string" ? cq.data : "";
    if (data.startsWith("approve:")) {
      await runner.resolveOneTapApproval(
        data.slice("approve:".length),
        "approve"
      );
    } else if (data.startsWith("cancel:")) {
      await runner.resolveOneTapApproval(data.slice("cancel:".length), "deny");
    } else if (data.startsWith("resume:")) {
      await runner.resolveHandoff(data.slice("resume:".length), "resumed");
    } else if (data.startsWith("cancel-handoff:")) {
      await runner.resolveHandoff(
        data.slice("cancel-handoff:".length),
        "cancelled"
      );
    } else if (data === "again") {
      const result = await runner.submitMessage({
        channel: "telegram",
        externalId: typeof cq.id === "string" ? `cb:${cq.id}` : undefined,
        text: "again",
      });
      await api.sendMessage(chatId, formatSubmitResult(result));
    }

    if (typeof cq.id === "string") {
      await api.answerCallbackQuery(cq.id);
    }
  }
}

/**
 * Starts long-polling Telegram updates and forwarding each to its chat's user.
 */
export function startTelegram(deps: StartTelegramDeps): { stop(): void } {
  const { api, chats, pollTimeoutSec = 25 } = deps;
  let stopped = false;
  let sleepTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeSleep: (() => void) | null = null;

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      wakeSleep = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        wakeSleep = null;
        resolve();
      }, ms);
    });

  let offset = 0;
  void (async () => {
    while (!stopped) {
      try {
        const updates = await api.getUpdates(offset, pollTimeoutSec);
        if (stopped) break;
        if (updates.length === 0) {
          await wait(50);
          continue;
        }
        for (const update of updates) {
          const rec = update as Record<string, any>;
          if (typeof rec?.update_id === "number" && rec.update_id >= offset) {
            offset = rec.update_id + 1;
          }
          if (stopped) break;
          await handleTelegramUpdate(rec, { api, chats, tap: deps.tap });
        }
      } catch {
        if (!stopped) {
          await wait(1000);
        }
      }
    }
  })();

  return {
    stop() {
      stopped = true;
      if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
      }
      if (wakeSleep) {
        const wake = wakeSleep;
        wakeSleep = null;
        wake();
      }
    },
  };
}
