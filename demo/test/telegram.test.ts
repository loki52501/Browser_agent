import { beforeEach, describe, expect, it, vi } from "vitest";
import { Approvals } from "../src/approvals";
import { handleUpdate, startTelegram, type TelegramApi } from "../src/channels/telegram";
import type { Engine } from "../src/engine/Engine";
import { EventBus } from "../src/events";
import type { Runner } from "../src/runner";

type SentMessage = {
  chatId: string;
  text: string;
  buttons?: { text: string; data: string }[];
};

type SentPhoto = {
  chatId: string;
  filePath: string;
  caption: string;
};

class FakeTelegramApi implements TelegramApi {
  sent: SentMessage[] = [];
  photos: SentPhoto[] = [];
  answered: string[] = [];
  updates: any[][] = [];
  getUpdatesCalls: { offset: number; timeoutSec: number }[] = [];

  async getUpdates(offset: number, timeoutSec: number): Promise<any[]> {
    this.getUpdatesCalls.push({ offset, timeoutSec });
    return this.updates.shift() ?? [];
  }

  async sendMessage(
    chatId: string,
    text: string,
    buttons?: { text: string; data: string }[],
  ): Promise<{ message_id: number }> {
    const record: SentMessage = buttons ? { chatId, text, buttons } : { chatId, text };
    this.sent.push(record);
    return { message_id: this.sent.length };
  }

  async answerCallbackQuery(id: string): Promise<void> {
    this.answered.push(id);
  }

  async sendPhoto(chatId: string, filePath: string, caption: string): Promise<void> {
    this.photos.push({ chatId, filePath, caption });
  }
}

let nextUpdateId = 1;
let nextCallbackId = 1;

function msg(chatId: string, text: string) {
  return { update_id: nextUpdateId++, message: { chat: { id: chatId }, text } };
}

function press(chatId: string, data: string) {
  return {
    update_id: nextUpdateId++,
    callback_query: { id: `cb_${nextCallbackId++}`, data, message: { chat: { id: chatId } } },
  };
}

describe("telegram channel", () => {
  let api: FakeTelegramApi;
  let runner: {
    start: ReturnType<typeof vi.fn>;
    replay: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
  };
  let approvals: Approvals;

  function deps(overrides: { ownerChatId: string | undefined }) {
    return {
      api,
      ownerChatId: overrides.ownerChatId,
      runner: runner as unknown as Runner,
      approvals,
    };
  }

  beforeEach(() => {
    api = new FakeTelegramApi();
    runner = {
      start: vi.fn().mockReturnValue({ taskId: "t1" }),
      replay: vi.fn().mockReturnValue({ taskId: "t1" }),
      status: vi.fn().mockReturnValue({ state: "idle" }),
    };
    approvals = new Approvals(60_000);
  });

  it("starts a task for the owner's message", async () => {
    await handleUpdate(msg("111", "buy the bat"), deps({ ownerChatId: "111" }));
    expect(runner.start).toHaveBeenCalledWith("buy the bat", "telegram");
    expect(api.sent.at(-1)).toMatchObject({ chatId: "111", text: "On it." });
  });

  it("starts nothing for a stranger, and tells them only their chat id on /start", async () => {
    await handleUpdate(msg("999", "buy the bat"), deps({ ownerChatId: "111" }));
    expect(runner.start).not.toHaveBeenCalled();
    expect(api.sent).toEqual([]);
    await handleUpdate(msg("999", "/start"), deps({ ownerChatId: "111" }));
    expect(api.sent).toEqual([{ chatId: "999", text: "This bot is private. Your chat id is 999." }]);
  });

  it("says busy when a task is running", async () => {
    runner.start.mockReturnValue({ busy: true });
    await handleUpdate(msg("111", "buy gloves"), deps({ ownerChatId: "111" }));
    expect(api.sent.at(-1)).toMatchObject({ text: "Busy with another task." });
  });

  it("replays on 'same order again' and on the Run again button", async () => {
    await handleUpdate(msg("111", "same order again"), deps({ ownerChatId: "111" }));
    await handleUpdate(press("111", "again"), deps({ ownerChatId: "111" }));
    expect(runner.replay).toHaveBeenCalledTimes(2);
  });

  it("resolves an approval from the owner's button press only", async () => {
    const { approvalId, decision } = approvals.request("t1", "About to pay");
    await handleUpdate(press("999", `approve:${approvalId}`), deps({ ownerChatId: "111" }));
    expect(approvals.pending()).not.toBeNull();
    await handleUpdate(press("111", `approve:${approvalId}`), deps({ ownerChatId: "111" }));
    expect(await decision).toBe("approve");
  });

  it("sends approval buttons for any channel and screenshot + Run again on telegram AI finish", async () => {
    const bus = new EventBus();
    const screenshot = vi.fn().mockResolvedValue(undefined);
    const engine = { screenshot } as unknown as Engine;
    const handle = startTelegram({
      api,
      ownerChatId: "111",
      runner: runner as unknown as Runner,
      approvals,
      bus,
      engine,
    });

    bus.emit({
      type: "approval-requested",
      taskId: "t1",
      approvalId: "a1",
      summary: "About to pay $100",
      channel: "phone",
      at: 1000,
    });

    await vi.waitFor(() => {
      expect(api.sent).toContainEqual({
        chatId: "111",
        text: "About to pay $100",
        buttons: [
          { text: "Approve", data: "approve:a1" },
          { text: "Cancel", data: "cancel:a1" },
        ],
      });
    });

    bus.emit({
      type: "task-finished",
      taskId: "t1",
      status: "done",
      summary: "Ordered bat",
      aiCalls: 3,
      ms: 4200,
      mode: "ai",
      channel: "telegram",
      at: 5200,
    });

    await vi.waitFor(() => {
      expect(screenshot).toHaveBeenCalledTimes(1);
      expect(api.photos).toHaveLength(1);
      expect(api.photos[0].chatId).toBe("111");
      expect(api.photos[0].caption).toContain("Ordered bat");
      expect(api.photos[0].caption).toContain("4.2s");
      expect(api.photos[0].caption).toContain("3");
      expect(api.sent.at(-1)).toMatchObject({
        chatId: "111",
        buttons: [{ text: "Run again", data: "again" }],
      });
    });

    handle.stop();
  });
});
