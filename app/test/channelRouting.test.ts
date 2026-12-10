import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChannelAccounts } from "../src/accounts/channels";
import { Accounts } from "../src/accounts/service";
import { UNKNOWN_CALLER_ACTION, UNKNOWN_CHAT_ACTION } from "../src/accounts/securityApi";
import { hashPasscode } from "../src/auth/crypto";
import { AuthServiceImpl } from "../src/auth/service";
import { PhoneContextService } from "../src/channels/phoneContext";
import { phoneCallers, telegramChats } from "../src/channelRouting";
import { createTelegramSender, handleTelegramUpdate, STRANGER_CHAT_REPLY, type TelegramApi, type TelegramButton } from "../src/channels/telegram";
import { CODE_CALL_REPLY, createVapiSender, handleVapiWebhook, UNKNOWN_CALLER_REPLY, UNKNOWN_CALLER_TEXT, type VapiDeps } from "../src/channels/vapi";
import type { PhoneLine } from "../src/harness";
import type { User, UserId } from "../src/model/accounts";
import { PersonaManager } from "../src/model/memory/persona";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { createPgStores, type PgStores } from "../src/model/store/pgStore";
import type { Channel } from "../src/model/types";
import { OutboxWorker } from "../src/runner/outbox";
import type { Runner, RunnerMessageInput } from "../src/runner/Runner";
import { TaskQueue } from "../src/runner/taskQueue";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeEngine, FakeLlm } from "./fakes";
import { freshSchema, pgAvailable, pgTestUrl } from "./pgTestDb";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SHOP = "http://127.0.0.1:4100";
const META = { ip: null, userAgent: null };
const noInvites = { send: async () => ({ kind: "refused" as const, reason: "Not in this test." }) };

class FakeTelegram implements TelegramApi {
  sent: Array<{ chatId: string; text: string; buttons?: TelegramButton[] }> = [];
  async getUpdates(): Promise<unknown[]> {
    return [];
  }
  async sendMessage(chatId: string, text: string, buttons?: TelegramButton[]): Promise<{ message_id: number }> {
    this.sent.push(buttons ? { chatId, text, buttons } : { chatId, text });
    return { message_id: this.sent.length };
  }
  async answerCallbackQuery(): Promise<void> {}
  async sendPhoto(): Promise<void> {}
}

interface Line {
  user: User;
  /** What reached this user's runner. */
  submitted: RunnerMessageInput[];
  real: TaskRunner;
  harness: { runner: Runner; phone: PhoneLine };
}

describe.skipIf(!pgAvailable)("phone calls and Telegram chats reach their own user's harness (P4)", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let stores: PgStores;
  let store: AccountsStore;
  let channels: ChannelAccounts;
  const lines = new Map<UserId, Line>();
  let owner: Line;
  let member: Line;
  let unverified: Line;
  let codeCallId = "";
  const controls: Array<{ url: string; payload: Record<string, unknown> }> = [];
  let vapi: VapiDeps;

  const harnessOf = async (userId: UserId) => lines.get(userId)!.harness;

  async function line(user: User, queue: TaskQueue): Promise<Line> {
    const userStore = stores.forUser(user.id);
    const real = new TaskRunner({
      store: userStore,
      queue,
      engine: new FakeEngine({ initialUrl: `${SHOP}/`, pages: { "/": { title: "Shop", elements: [], pageText: "" } } }),
      llm: new FakeLlm(),
      shopUrl: SHOP,
      allowRealWeb: false,
      auth: new AuthServiceImpl({ store: userStore, encryptionKey: KEY }),
    });
    const submitted: RunnerMessageInput[] = [];
    // The real runner decides approvals and reports status; a request is recorded, not run.
    const runner = {
      submitMessage: async (msg: RunnerMessageInput) => {
        submitted.push(msg);
        return { action: "started_task", taskId: "t", conversationId: "c" };
      },
      status: () => real.status(),
      resolveOneTapApproval: (id: string, decision: "approve" | "deny") => real.resolveOneTapApproval(id, decision),
      resolveHandoff: (id: string, outcome: "resumed" | "cancelled") => real.resolveHandoff(id, outcome),
      cancelActive: () => real.cancelActive(),
      onEvent: () => () => undefined,
    } as unknown as Runner;
    const persona = new PersonaManager(userStore);
    const context = new PhoneContextService({
      listFacts: () => userStore.persona.listFacts(),
      setFact: async (key, value) => {
        await persona.setStatedFact(key, value, "phone");
      },
      recentEpisodes: async () => [],
      currentActivity: async () => "idle",
    });
    return { user, submitted, real, harness: { runner, phone: { caller: { kind: "user", runner, context }, liveControlUrl: () => undefined } } };
  }

  async function newMember(username: string, phone: string): Promise<User> {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO users (username, phone_e164, password_hash, role, status) VALUES ($1, $2, $3, 'member', 'active') RETURNING id`,
      [username, phone, await hashPasscode("x")],
    );
    return (await store.credentials(rows[0].id as UserId))!.user;
  }

  const toolCall = (number: string | undefined, callId: string, name: string, args: Record<string, unknown> = {}) =>
    handleVapiWebhook(
      { message: { type: "tool-calls", call: { id: callId, ...(number ? { customer: { number } } : {}) }, toolCallList: [{ id: "tc", function: { name, arguments: args } }] } },
      "s3cret",
      vapi,
    ).then((res) => (res.json as { results: Array<{ result: string }> }).results[0].result);

  async function auditCount(action: string, target: string): Promise<number> {
    const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND target = $2`, [action, target]);
    return rows[0].n;
  }

  /** A task waiting on an approval of this level, in this user's harness. */
  async function pendingApproval(l: Line, level: "full" | "one_tap"): Promise<string> {
    const userStore = stores.forUser(l.user.id);
    const conv = await userStore.conversations.getOrCreateActive("phone", 6);
    const task = await userStore.tasks.create({ conversationId: conv.id, channel: "phone", mode: "ai", goal: "Buy", status: "waiting_approval", checkpoint: { goal: "Buy", criteria: [], checked: [], next: null } as never });
    const auth = new AuthServiceImpl({ store: userStore, encryptionKey: KEY });
    const { approval } = await auth.createApprovalRequest({ taskId: task.id, level, step: { action: "click", role: "button", name: "Pay" } as never, site: "shop", summary: "Pay $40" });
    return approval.id;
  }

  beforeAll(async () => {
    db = await freshSchema("channel_routing");
    await runMigrations(db.pool);
    stores = createPgStores({ connectionString: pgTestUrl, options: `-c search_path=${db.schema},public` });
    store = new AccountsStore(stores.allPool);
    const accounts = new Accounts({ store, encryptionKey: KEY });
    let calls = 0;
    channels = new ChannelAccounts({
      store,
      audit: (entry) => accounts.audit(entry),
      callCode: async () => ({ placed: true, vapiCallId: `code-call-${++calls}` }),
    });
    const ownerUser = await store.updateOwner({ username: "olivia", phone: "+15550100000", passwordHash: await hashPasscode("x") });
    await channels.adoptOwnerChannels({ telegramChatId: "100", phone: "+15550100000" });
    const memberUser = await newMember("mia", "+15550200000");
    await store.verifyOwnerPhone("+15550200000", new Date()); // not the owner: does nothing
    const unverifiedUser = await newMember("uma", "+15550300000");

    const queue = new TaskQueue({ tasks: stores.all.tasks, runnerFor: async (userId) => lines.get(userId)!.real });
    owner = await line(ownerUser, queue);
    member = await line(memberUser, queue);
    unverified = await line(unverifiedUser, queue);
    for (const l of [owner, member, unverified]) lines.set(l.user.id, l);

    // The member verifies their number the way /account does, and links chat 200.
    const codes: string[] = [];
    const verifier = new ChannelAccounts({
      store,
      audit: (entry) => accounts.audit(entry),
      callCode: async (_phone, code) => {
        codes.push(code);
        return { placed: true, vapiCallId: "member-code-call" };
      },
    });
    await verifier.startPhoneCheck(memberUser, META);
    expect(await verifier.confirmPhone(memberUser, codes[0], META)).toBe("verified");
    expect(await channels.linkTelegram("200", (await channels.telegramCode(memberUser, META)).code)).toBe("linked");

    // A code call to the unverified user is in flight.
    await channels.startPhoneCheck(unverifiedUser, META);
    codeCallId = `code-call-${calls}`;

    vapi = {
      secret: "s3cret",
      callerOf: phoneCallers(channels, harnessOf),
      postControl: async (url, payload) => {
        controls.push({ url, payload });
      },
    };
  });

  afterAll(async () => {
    await stores?.close();
    await db?.drop();
  });

  describe("Vapi", () => {
    it("runs a call from a verified number in that user's harness only", async () => {
      expect(await toolCall("+15550200000", "call-m1", "start_task", { goal: "find a ball" })).toBe("Started.");
      expect(member.submitted).toEqual([{ channel: "phone", callId: "call-m1", text: "find a ball" }]);
      expect(owner.submitted).toEqual([]);

      expect(await toolCall("+15550100000", "call-o1", "start_task", { goal: "book a table" })).toBe("Started.");
      expect(owner.submitted).toEqual([{ channel: "phone", callId: "call-o1", text: "book a table" }]);
      expect(member.submitted).toHaveLength(1);
    });

    it("answers get_context and remember from the caller's own memory", async () => {
      await new PersonaManager(stores.forUser(owner.user.id)).setStatedFact("name", "Olivia", "phone");
      expect(await toolCall("+15550200000", "call-m2", "remember", { key: "name", value: "Mia" })).toBe("Saved name.");
      const memberContext = await toolCall("+15550200000", "call-m2", "get_context");
      expect(memberContext).toContain("name: Mia");
      expect(memberContext).not.toContain("Olivia");
      expect(await toolCall("+15550100000", "call-o2", "get_context")).toContain("name: Olivia");
      expect((await stores.forUser(owner.user.id).persona.listFacts()).map((f) => f.value)).not.toContain("Mia");
    });

    it("answers prepare_request from the caller's own saved preferences only", async () => {
      expect(await toolCall("+15550100000", "call-o3", "remember", { key: "stops", value: "nonstop only" })).toBe("Saved stops.");
      const ownerPlan = await toolCall("+15550100000", "call-o3", "prepare_request", { request: "book a flight to Chennai" });
      expect(ownerPlan).toContain("stops: nonstop only");
      const memberPlan = await toolCall("+15550200000", "call-m3", "prepare_request", { request: "book a flight to Chennai" });
      expect(memberPlan).toContain("Checklist: flight.");
      expect(memberPlan).not.toContain("nonstop only");
      expect(memberPlan).not.toContain("Known from saved details");
      expect(memberPlan).toContain("stops (preference");
    });

    it("refuses an unknown number: nothing runs, the refusal is spoken, Vapi hangs up, and it is audited once", async () => {
      const stranger = "+15559990000";
      expect(await toolCall(stranger, "call-x1", "start_task", { goal: "spend money" })).toBe(UNKNOWN_CALLER_REPLY);
      expect(await toolCall(stranger, "call-x1", "get_context")).toBe(UNKNOWN_CALLER_REPLY);
      await handleVapiWebhook(
        { message: { type: "status-update", status: "in-progress", call: { id: "call-x1", customer: { number: stranger }, monitor: { controlUrl: "https://control.vapi/x1" } } } },
        "s3cret",
        vapi,
      );
      expect(controls).toEqual([{ url: "https://control.vapi/x1", payload: { type: "say", content: UNKNOWN_CALLER_TEXT, endCallAfterSpoken: true } }]);
      expect([...owner.submitted, ...member.submitted].map((m) => m.text)).not.toContain("spend money");
      expect(await auditCount(UNKNOWN_CALLER_ACTION, stranger)).toBe(1);
      // No number at all (a web call) is a stranger too.
      expect(await toolCall(undefined, "call-x2", "task_status")).toBe(UNKNOWN_CALLER_REPLY);
    });

    it("refuses a user's number until a call verified it", async () => {
      expect(await toolCall("+15550300000", "call-u1", "start_task", { goal: "hello" })).toBe(UNKNOWN_CALLER_REPLY);
      expect(unverified.submitted).toEqual([]);
      expect(await auditCount(UNKNOWN_CALLER_ACTION, "+15550300000")).toBe(1);
    });

    it("lets the call that reads a code act for no one, without counting it as a stranger", async () => {
      const before = controls.length;
      expect(await toolCall("+15550300000", codeCallId, "get_context")).toBe(CODE_CALL_REPLY);
      await handleVapiWebhook(
        { message: { type: "status-update", status: "in-progress", call: { id: codeCallId, customer: { number: "+15550300000" }, monitor: { controlUrl: "https://control.vapi/code" } } } },
        "s3cret",
        vapi,
      );
      expect(controls).toHaveLength(before);
      expect(unverified.submitted).toEqual([]);
      const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = $1 AND detail_json->>'call' = $2`, [UNKNOWN_CALLER_ACTION, codeCallId]);
      expect(rows[0].n).toBe(0);
    });

    it("never passes a full approval by voice, even from the user's own verified number", async () => {
      const full = await pendingApproval(member, "full");
      expect(await toolCall("+15550200000", "call-m3", "decide", { decision: "approve" })).toBe("Approval requires the secure web page or is no longer pending.");
      expect((await stores.forUser(member.user.id).approvals.get(full))?.status).toBe("pending");
      await stores.forUser(member.user.id).approvals.deny(full, "denied");
    });

    it("decides a one-tap approval only for the caller's own task", async () => {
      const ownersApproval = await pendingApproval(owner, "one_tap");
      await stores.forUser(member.user.id).tasks.listRecoverable();
      expect(await toolCall("+15550200000", "call-m4", "decide", { decision: "approve" })).toBe("Nothing is waiting for a decision.");
      expect((await stores.forUser(owner.user.id).approvals.get(ownersApproval))?.status).toBe("pending");
      expect(await toolCall("+15550100000", "call-o4", "decide", { decision: "approve" })).toBe("Approved.");
      expect((await stores.forUser(owner.user.id).approvals.get(ownersApproval))?.status).toBe("approved");
    });
  });

  describe("Telegram", () => {
    const message = (chatId: string, text: string, id = Math.floor(Math.random() * 1e9)) => ({ message: { message_id: id, chat: { id: Number(chatId) }, text } });

    it("runs a linked chat's messages in its user's harness, the owner's chat from the environment included", async () => {
      const api = new FakeTelegram();
      const chats = telegramChats(channels, harnessOf, noInvites);
      await handleTelegramUpdate(message("200", "find shoes", 11), { api, chats });
      await handleTelegramUpdate(message("100", "find socks", 12), { api, chats });
      expect(member.submitted.at(-1)).toEqual({ channel: "telegram", externalId: "11", text: "find shoes" });
      expect(owner.submitted.at(-1)).toEqual({ channel: "telegram", externalId: "12", text: "find socks" });
      expect(api.sent).toEqual([
        { chatId: "200", text: "On it." },
        { chatId: "100", text: "On it." },
      ]);
    });

    it("gives an unknown chat one short reply and one audit row, then links it with /link", async () => {
      const api = new FakeTelegram();
      const chats = telegramChats(channels, harnessOf, noInvites);
      await handleTelegramUpdate(message("300", "buy a car"), { api, chats });
      await handleTelegramUpdate(message("300", "hello?"), { api, chats });
      expect(api.sent).toEqual([{ chatId: "300", text: STRANGER_CHAT_REPLY }]);
      expect(await auditCount(UNKNOWN_CHAT_ACTION, "300")).toBe(1);
      expect([...owner.submitted, ...member.submitted, ...unverified.submitted].map((m) => m.text)).not.toContain("buy a car");

      await handleTelegramUpdate(message("300", "/link NOTACODE22"), { api, chats });
      expect(api.sent.at(-1)?.text).toContain("did not work");
      const { code } = await channels.telegramCode(unverified.user, META);
      await handleTelegramUpdate(message("300", `/link ${code}`), { api, chats });
      expect(api.sent.at(-1)?.text).toMatch(/^Linked\./);
      await handleTelegramUpdate(message("300", "now find a bike", 31), { api, chats });
      expect(unverified.submitted.at(-1)).toEqual({ channel: "telegram", externalId: "31", text: "now find a bike" });
    });

    it("lets a chat's buttons decide only its own user's approvals", async () => {
      const api = new FakeTelegram();
      const chats = telegramChats(channels, harnessOf, noInvites);
      const ownersApproval = await pendingApproval(owner, "one_tap");
      await handleTelegramUpdate({ callback_query: { id: "cb1", data: `approve:${ownersApproval}`, message: { chat: { id: 200 } } } }, { api, chats });
      expect((await stores.forUser(owner.user.id).approvals.get(ownersApproval))?.status).toBe("pending");
      await handleTelegramUpdate({ callback_query: { id: "cb2", data: `approve:${ownersApproval}`, message: { chat: { id: 100 } } } }, { api, chats });
      expect((await stores.forUser(owner.user.id).approvals.get(ownersApproval))?.status).toBe("approved");
    });
  });

  it("sends each user's replies, approvals, portal links and call-backs to their own chat and phone only", async () => {
    const api = new FakeTelegram();
    const posted: Array<{ url: string; body: { customer?: { number: string } } }> = [];
    const worker = new OutboxWorker({ store: stores.all, userOf: (userId) => ({ channels: "all" as const, store: stores.forUser(userId) }), baseBackoffMs: 1 });
    worker.registerSender(createTelegramSender({ api, chatOf: async (userId) => (await channels.reachOf(userId)).telegramChatId }));
    worker.registerSender(
      createVapiSender({
        vapiApiKey: "k",
        vapiAssistantId: "a",
        vapiPhoneNumberId: "n",
        getControlUrl: () => undefined,
        phoneOf: async (userId) => (await channels.reachOf(userId)).phone,
        fetchFn: (async (url: string, init?: RequestInit) => {
          posted.push({ url: String(url), body: JSON.parse(String(init?.body)) });
          return new Response(JSON.stringify({ id: "out-1" }), { status: 201 });
        }) as typeof fetch,
      }),
    );
    // A user with no chat and no verified number: Uma, once her chat is unlinked.
    await channels.unlinkTelegram(unverified.user, META);
    const enqueue = async (l: Line, channel: Channel, kind: string, payload: Record<string, unknown>) => {
      const userStore = stores.forUser(l.user.id);
      const conv = await userStore.conversations.getOrCreateActive("panel", 6);
      await userStore.outbox.enqueue({ conversationId: conv.id, channel, kind, payload, maxAttempts: 1 });
    };
    await enqueue(member, "telegram", "text", { text: "mia's result" });
    await enqueue(member, "telegram", "approval_request", { approvalId: "a1", level: "one_tap", summary: "mia approves" });
    await enqueue(member, "telegram", "handoff_request", { handoffId: "h1", reason: "mia's captcha", portalUrl: "https://x/portal/1" });
    await enqueue(member, "phone", "callback", { text: "mia, your answer" });
    await enqueue(owner, "telegram", "text", { text: "olivia's result" });
    await enqueue(owner, "phone", "callback", { text: "olivia, your answer" });
    await enqueue(unverified, "telegram", "text", { text: "uma's result" });
    await enqueue(unverified, "phone", "callback", { text: "uma, your answer" });
    await worker.dispatchOnce();

    const toChat = (chatId: string) => api.sent.filter((m) => m.chatId === chatId).map((m) => m.text);
    expect(toChat("200").sort()).toEqual(["mia approves", "mia's result", expect.stringContaining("mia's captcha")].sort());
    expect(toChat("100")).toEqual(["olivia's result"]);
    expect(api.sent.map((m) => m.text).join("\n")).not.toContain("uma's result");
    expect(posted.map((p) => [p.body.customer?.number, (p.body as { assistantOverrides?: { firstMessage?: string } }).assistantOverrides?.firstMessage])).toEqual([
      ["+15550200000", "mia, your answer"],
      ["+15550100000", "olivia, your answer"],
    ]);
    const { rows } = await db.pool.query(`SELECT channel, status, last_error FROM outbox WHERE user_id = $1 ORDER BY channel`, [unverified.user.id]);
    expect(rows).toEqual([
      { channel: "phone", status: "failed", last_error: "This user has no verified phone number" },
      { channel: "telegram", status: "failed", last_error: "This user has not linked a Telegram chat" },
    ]);
  });
});
