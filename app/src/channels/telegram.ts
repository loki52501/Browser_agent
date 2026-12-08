import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { NO_CHANNEL_TAP, type ChannelEdge, type ChannelTap } from "../model/types";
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

/** Dependencies for handling a single inbound Telegram update. */
export interface TelegramUpdateDeps {
  api: TelegramApi;
  ownerChatId: string | undefined;
  runner: Runner;
  /** Times each update as a CATScan `channel.edge` (main.ts passes it). */
  tap?: ChannelTap;
}

/** Dependencies for `startTelegram` polling loop. */
export interface StartTelegramDeps extends TelegramUpdateDeps {
  pollTimeoutSec?: number;
}

/** Options for constructing the outbound Telegram `ChannelSender`. */
export interface TelegramSenderOptions {
  api?: TelegramApi;
  ownerChatId?: string;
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
  const { api, ownerChatId } = opts;

  function requireConfigured(): { api: TelegramApi; chatId: string } {
    if (!api || !ownerChatId) {
      throw new Error("Telegram sender is not configured");
    }
    return { api, chatId: ownerChatId };
  }

  return {
    channel: "telegram",

    isConfigured(): boolean {
      return Boolean(api && ownerChatId);
    },

    async sendText(text: string, sendOpts?: ChannelSendOptions): Promise<void> {
      const { api: client, chatId } = requireConfigured();
      const meta = sendOpts?.metadata;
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
      const { api: client, chatId } = requireConfigured();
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
      const { api: client, chatId } = requireConfigured();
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
 * Processes a single Telegram `getUpdates` payload and routes owner commands/callbacks to `Runner`.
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
  const { api, ownerChatId, runner } = deps;

  if (update?.message) {
    const rawChatId = update.message.chat?.id;
    if (rawChatId === undefined || rawChatId === null) return;
    const chatId = String(rawChatId);
    const text =
      typeof update.message.text === "string" ? update.message.text : "";
    const trimmed = text.trim();

    edge.set({ owner: Boolean(ownerChatId) && chatId === ownerChatId });
    if (!ownerChatId || chatId !== ownerChatId) {
      if (trimmed === "/start") {
        await api.sendMessage(
          chatId,
          `This bot is private. Your chat id is ${chatId}.`
        );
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

    edge.set({ owner: Boolean(ownerChatId) && chatId === ownerChatId });
    if (!ownerChatId || chatId !== ownerChatId) {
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
 * Starts long-polling Telegram updates and forwarding them to `Runner`.
 */
export function startTelegram(deps: StartTelegramDeps): { stop(): void } {
  const { api, ownerChatId, runner, pollTimeoutSec = 25 } = deps;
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
          await handleTelegramUpdate(rec, { api, ownerChatId, runner, tap: deps.tap });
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
