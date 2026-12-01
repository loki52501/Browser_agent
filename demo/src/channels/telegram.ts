import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Approvals } from "../approvals";
import type { Engine } from "../engine/Engine";
import type { EventBus } from "../events";
import type { Handoffs } from "../handoff";
import type { Runner } from "../runner";
import { interpret } from "./terminal";

export interface TelegramButton {
  text: string;
  data?: string;
  url?: string;
}

export interface TelegramApi {
  getUpdates(offset: number, timeoutSec: number): Promise<any[]>;
  sendMessage(
    chatId: string,
    text: string,
    buttons?: TelegramButton[],
  ): Promise<{ message_id: number }>;
  answerCallbackQuery(id: string): Promise<void>;
  sendPhoto(chatId: string, filePath: string, caption: string): Promise<void>;
}

export function httpTelegramApi(token: string): TelegramApi {
  const endpoint = (method: string) => `https://api.telegram.org/bot${token}/${method}`;

  async function postJson<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(endpoint(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as { ok: boolean; result?: T; description?: string };
    if (!res.ok || !data.ok) {
      throw new Error(`Telegram ${method} failed: ${data.description ?? res.statusText}`);
    }
    return data.result as T;
  }

  return {
    async getUpdates(offset: number, timeoutSec: number): Promise<any[]> {
      const result = await postJson<any[]>("getUpdates", { offset, timeout: timeoutSec });
      return Array.isArray(result) ? result : [];
    },

    async sendMessage(
      chatId: string,
      text: string,
      buttons?: TelegramButton[],
    ): Promise<{ message_id: number }> {
      const body: Record<string, unknown> = { chat_id: chatId, text };
      if (buttons && buttons.length > 0) {
        body.reply_markup = {
          inline_keyboard: [
            buttons.map((b) =>
              b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data ?? "" },
            ),
          ],
        };
      }
      const result = await postJson<{ message_id: number }>("sendMessage", body);
      return { message_id: result.message_id };
    },

    async answerCallbackQuery(id: string): Promise<void> {
      await postJson<boolean>("answerCallbackQuery", { callback_query_id: id });
    },

    async sendPhoto(chatId: string, filePath: string, caption: string): Promise<void> {
      const bytes = readFileSync(filePath);
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", caption);
      form.append("photo", new Blob([bytes], { type: "image/png" }), basename(filePath));

      const res = await fetch(endpoint("sendPhoto"), {
        method: "POST",
        body: form,
      });
      const data = (await res.json()) as { ok: boolean; description?: string };
      if (!res.ok || !data.ok) {
        throw new Error(`Telegram sendPhoto failed: ${data.description ?? res.statusText}`);
      }
    },
  };
}

async function replyReplay(chatId: string, api: TelegramApi, runner: Runner): Promise<void> {
  const res = runner.replay("telegram");
  if ("busy" in res) {
    await api.sendMessage(chatId, "Busy with another task.");
  } else if ("none" in res) {
    await api.sendMessage(chatId, "Nothing to replay yet.");
  } else {
    await api.sendMessage(chatId, "On it.");
  }
}

export async function handleUpdate(
  update: any,
  deps: {
    api: TelegramApi;
    ownerChatId: string | undefined;
    runner: Runner;
    approvals: Approvals;
    handoffs?: Handoffs;
  },
): Promise<void> {
  const { api, ownerChatId, runner, approvals, handoffs } = deps;

  if (update?.message) {
    const rawChatId = update.message.chat?.id;
    if (rawChatId === undefined || rawChatId === null) return;
    const chatId = String(rawChatId);
    const text = typeof update.message.text === "string" ? update.message.text : "";
    const trimmed = text.trim();

    if (!ownerChatId || chatId !== ownerChatId) {
      if (trimmed === "/start") {
        await api.sendMessage(chatId, `This bot is private. Your chat id is ${chatId}.`);
      }
      return;
    }

    if (trimmed === "/start") {
      await api.sendMessage(chatId, "Ready. Send a task, or say 'again' to replay.");
      return;
    }

    const parsed = interpret(text, false);
    if (parsed.kind === "ignore") return;

    if (parsed.kind === "replay") {
      await replyReplay(chatId, api, runner);
      return;
    }

    if (parsed.kind === "goal") {
      const res = runner.start(parsed.goal!, "telegram");
      if ("busy" in res) {
        await api.sendMessage(chatId, "Busy with another task.");
      } else {
        await api.sendMessage(chatId, "On it.");
      }
    }
    return;
  }

  if (update?.callback_query) {
    const cq = update.callback_query;
    const rawChatId = cq.message?.chat?.id;
    if (rawChatId === undefined || rawChatId === null) return;
    const chatId = String(rawChatId);

    if (!ownerChatId || chatId !== ownerChatId) {
      return;
    }

    const data = typeof cq.data === "string" ? cq.data : "";
    if (data.startsWith("approve:")) {
      approvals.resolve(data.slice("approve:".length), "approve");
    } else if (data.startsWith("cancel:")) {
      approvals.resolve(data.slice("cancel:".length), "cancel");
    } else if (data.startsWith("resume:") && handoffs) {
      handoffs.resolve(data.slice("resume:".length), "resumed");
    } else if (data.startsWith("cancel-handoff:") && handoffs) {
      handoffs.resolve(data.slice("cancel-handoff:".length), "cancelled");
    } else if (data === "again") {
      await replyReplay(chatId, api, runner);
    }

    if (typeof cq.id === "string") {
      await api.answerCallbackQuery(cq.id);
    }
  }
}

export function startTelegram(deps: {
  api: TelegramApi;
  ownerChatId: string | undefined;
  runner: Runner;
  approvals: Approvals;
  handoffs?: Handoffs;
  bus: EventBus;
  engine: Engine;
}): { stop(): void } {
  const { api, ownerChatId, runner, approvals, handoffs, bus, engine } = deps;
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

  const unsub = bus.on((event) => {
    if (!ownerChatId) return;

    if (event.type === "approval-requested") {
      void api
        .sendMessage(ownerChatId, event.summary, [
          { text: "Approve", data: `approve:${event.approvalId}` },
          { text: "Cancel", data: `cancel:${event.approvalId}` },
        ])
        .catch(() => {});
      return;
    }

    if (event.type === "handoff-requested") {
      const buttons: TelegramButton[] = [];
      if (event.portalUrl.startsWith("https://")) {
        buttons.push({ text: "Open Verification Portal", url: event.portalUrl });
      }
      buttons.push({ text: "Resume Agent", data: `resume:${event.handoffId}` });
      buttons.push({ text: "Cancel", data: `cancel-handoff:${event.handoffId}` });

      const message = [
        `Verification required: ${event.reason}`,
        `Portal: ${event.portalUrl}`,
        "Complete login, MFA, or bot check in the portal, then tap Resume.",
      ].join("\n\n");

      void api.sendMessage(ownerChatId, message, buttons).catch(() => {});
      return;
    }

    if (event.type === "task-finished" && (event.channel === "telegram" || (event.channel === "phone" && event.status === "done"))) {
      void (async () => {
        const filePath = join(tmpdir(), `agentic-browser-${randomUUID()}.png`);
        const secs = (event.ms / 1000).toFixed(1);
        const caption = `${event.summary} (${secs}s, ${event.aiCalls} AI ${event.aiCalls === 1 ? "call" : "calls"})`.slice(
          0,
          1020,
        );
        try {
          await engine.screenshot(filePath);
          await api.sendPhoto(ownerChatId, filePath, caption);
        } catch {
          await api.sendMessage(ownerChatId, caption).catch(() => {});
        } finally {
          try {
            unlinkSync(filePath);
          } catch {
            // ignore if file was not created
          }
        }

        if (
          event.channel === "telegram" &&
          event.mode === "ai" &&
          event.status === "done" &&
          !/^Could not\b/i.test(event.summary)
        ) {
          await api
            .sendMessage(ownerChatId, "Run that again?", [{ text: "Run again", data: "again" }])
            .catch(() => {});
        }
      })();
    }
  });

  let offset = 0;
  void (async () => {
    while (!stopped) {
      try {
        const updates = await api.getUpdates(offset, 25);
        if (stopped) break;
        if (updates.length === 0) {
          await wait(50);
          continue;
        }
        for (const update of updates) {
          if (typeof update?.update_id === "number" && update.update_id >= offset) {
            offset = update.update_id + 1;
          }
          if (stopped) break;
          await handleUpdate(update, { api, ownerChatId, runner, approvals, handoffs });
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
      unsub();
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
