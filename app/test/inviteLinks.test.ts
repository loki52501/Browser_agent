import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChannelAccounts } from "../src/accounts/channels";
import { createAccountsHttp, SESSION_COOKIE } from "../src/accounts/http";
import { InviteLinks } from "../src/accounts/invites";
import { Accounts } from "../src/accounts/service";
import { hashPasscode } from "../src/auth/crypto";
import { telegramChats } from "../src/channelRouting";
import { handleTelegramUpdate, INVITE_USAGE, STRANGER_CHAT_REPLY, type TelegramApi, type TelegramButton } from "../src/channels/telegram";
import { handleVapiWebhook, VAPI_SYSTEM_PROMPT, VAPI_TOOLS, type VapiDeps } from "../src/channels/vapi";
import type { PhoneLine } from "../src/harness";
import { createPublicApp } from "../src/http/publicApp";
import type { User, UserId } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import type { Runner } from "../src/runner/Runner";
import { FakeMail } from "./fakes/mail";
import { freshSchema, pgAvailable } from "./pgTestDb";

const KEY = "invite-links-test-key";
const PASSWORD = "plum-tractor-violet-81";
const PUBLIC = "https://browser-cloud.example";
const META = { ip: null, userAgent: null };

class FakeTelegram implements TelegramApi {
  sent: Array<{ chatId: string; text: string; buttons?: TelegramButton[] }> = [];
  async getUpdates(): Promise<unknown[]> {
    return [];
  }
  async sendMessage(chatId: string, text: string): Promise<{ message_id: number }> {
    this.sent.push({ chatId, text });
    return { message_id: this.sent.length };
  }
  async answerCallbackQuery(): Promise<void> {}
  async sendPhoto(): Promise<void> {}
}

const linkIn = (text: string) => /https:\/\/browser-cloud\.example\/invite\/([A-Za-z0-9_-]{20,})/.exec(text)?.[1] ?? null;

describe.skipIf(!pgAvailable)("invite links asked for on a channel (P8)", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let store: AccountsStore;
  let accounts: Accounts;
  let channels: ChannelAccounts;
  let invites: InviteLinks;
  let owner: User;
  let admin: User;
  let member: User;
  const tg = new FakeTelegram();
  const mail = new FakeMail();

  async function newUser(username: string, role: "admin" | "member", phone: string, chat: string): Promise<User> {
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO users (username, phone_e164, password_hash, role, status, telegram_chat_id) VALUES ($1, $2, $3, $4, 'active', $5) RETURNING id`,
      [username, phone, await hashPasscode(PASSWORD), role, chat],
    );
    return (await store.credentials(rows[0].id as UserId))!.user;
  }

  async function inviteCount(): Promise<number> {
    return (await db.pool.query(`SELECT count(*)::int AS n FROM invites`)).rows[0].n;
  }

  async function auditDetails(action: string): Promise<Array<{ outcome: string; user_id: string; detail_json: Record<string, unknown> }>> {
    return (await db.pool.query(`SELECT outcome, user_id, detail_json FROM audit_log WHERE action = $1 ORDER BY id`, [action])).rows;
  }

  beforeAll(async () => {
    db = await freshSchema("invite_links");
    await runMigrations(db.pool);
    store = new AccountsStore(db.pool);
    accounts = new Accounts({ store, encryptionKey: KEY });
    channels = new ChannelAccounts({ store, audit: (e) => accounts.audit(e), callCode: null, mail, publicBaseUrl: () => PUBLIC });
    owner = await store.updateOwner({ username: "olivia", phone: "+15550100000", passwordHash: await hashPasscode(PASSWORD) });
    await store.linkOwnerChat("100");
    admin = await newUser("ada", "admin", "+15550200000", "200");
    member = await newUser("mia", "member", "+15550300000", "300");
    invites = new InviteLinks({
      accounts,
      userOf: async (id) => (await store.credentials(id))?.user ?? null,
      publicBaseUrl: () => PUBLIC,
      telegram: async (chatId, text) => void (await tg.sendMessage(chatId, text)),
      mail,
      ownerEmail: "owner@example.com",
    });
  });

  afterAll(async () => {
    await db?.drop();
  });

  beforeEach(() => {
    tg.sent = [];
    mail.messages.length = 0;
  });

  describe("Telegram /invite", () => {
    const harnessOf = async () => ({ runner: {} as Runner, phone: {} as PhoneLine });
    const say = (chatId: string, text: string) =>
      handleTelegramUpdate({ message: { message_id: 1, chat: { id: Number(chatId) }, text } }, { api: tg, chats: telegramChats(channels, harnessOf, invites) });

    it("sends the owner the link in their own chat, on the public base URL, and audits it as via telegram", async () => {
      await say("100", "/invite +1 (555) 010-1111");
      expect(tg.sent).toHaveLength(1);
      expect(tg.sent[0].chatId).toBe("100");
      expect(tg.sent[0].text).toContain("+15550101111 (member)");
      const token = linkIn(tg.sent[0].text);
      expect(token).not.toBeNull();
      expect(await accounts.openInvite(token!)).toMatchObject({ phone: "+15550101111", role: "member" });
      expect((await auditDetails("invite.create")).at(-1)).toMatchObject({ outcome: "ok", user_id: owner.id, detail_json: { via: "telegram", role: "member" } });
    });

    it("lets an admin invite a member but not an admin", async () => {
      await say("200", "/invite +15550102222 admin");
      expect(tg.sent).toEqual([{ chatId: "200", text: "Only the owner can invite an admin." }]);
      await say("200", "/invite +15550102222");
      expect(tg.sent.at(-1)?.chatId).toBe("200");
      expect(linkIn(tg.sent.at(-1)!.text)).not.toBeNull();
    });

    it("lets the owner invite an admin", async () => {
      await say("100", "/invite +15550102223 admin");
      expect(tg.sent.at(-1)?.text).toContain("(admin)");
    });

    it("refuses a member, makes no invite, and audits the refusal", async () => {
      const before = await inviteCount();
      await say("300", "/invite +15550103333");
      expect(tg.sent).toEqual([{ chatId: "300", text: "Only the owner and admins can invite people." }]);
      expect(await inviteCount()).toBe(before);
      expect((await auditDetails("invite.create")).at(-1)).toMatchObject({ outcome: "denied", user_id: member.id, detail_json: { via: "telegram" } });
    });

    it("answers a bad number with the format, and a bare /invite with the usage", async () => {
      const before = await inviteCount();
      await say("100", "/invite 12345");
      await say("100", "/invite");
      expect(tg.sent.map((m) => m.text)).toEqual(["Use the international format, such as +14155550123.", INVITE_USAGE]);
      expect(await inviteCount()).toBe(before);
    });

    it("emails the link with `email` and says so in the chat, without the link", async () => {
      await say("100", "/invite +15550104444 email");
      expect(mail.messages).toHaveLength(1);
      expect(mail.messages[0]).toMatchObject({ to: "owner@example.com", subject: "Invite link" });
      expect(mail.messages[0].text).toContain("+15550104444 (member)");
      expect(linkIn(mail.messages[0].text)).not.toBeNull();
      expect(tg.sent).toHaveLength(1);
      expect(tg.sent[0].text).toMatch(/^Sent the invite link for \+15550104444 \(member\) to your email\./);
      expect(linkIn(tg.sent[0].text)).toBeNull();
    });

    it("refuses email for an admin with no confirmed address", async () => {
      const before = await inviteCount();
      await say("200", "/invite +15550105555 email");
      expect(tg.sent[0].text).toContain("no confirmed email address");
      expect(mail.messages).toHaveLength(0);
      expect(await inviteCount()).toBe(before);
    });

    it("gives an unlinked chat the private-bot reply and makes nothing", async () => {
      const before = await inviteCount();
      await say("999", "/invite +15550106666");
      expect(tg.sent).toEqual([{ chatId: "999", text: STRANGER_CHAT_REPLY }]);
      expect(await inviteCount()).toBe(before);
    });
  });

  describe("Vapi invite_user", () => {
    const runner = {} as Runner;
    const call = (who: User, args: Record<string, unknown>) => {
      const deps: VapiDeps = {
        secret: "s3cret",
        callerOf: async () => ({ kind: "user", runner, invite: (ask) => invites.send(who.id, ask, "phone", META) }),
      };
      return handleVapiWebhook(
        { message: { type: "tool-calls", call: { id: "c1", customer: { number: who.phone } }, toolCallList: [{ id: "tc", function: { name: "invite_user", arguments: args } }] } },
        "s3cret",
        deps,
      ).then((res) => (res.json as { results: Array<{ result: string }> }).results[0].result);
    };

    it("is a tool the assistant is told to use, with the number read back and no link spoken", () => {
      const tool = VAPI_TOOLS.find((t) => (t as { function?: { name?: string } }).function?.name === "invite_user");
      expect(tool).toBeDefined();
      expect(VAPI_SYSTEM_PROMPT).toContain("invite_user");
      expect(VAPI_SYSTEM_PROMPT).toContain("digit by digit");
      expect(VAPI_SYSTEM_PROMPT).toContain("never read a link");
    });

    it("sends the link to the caller's own Telegram, and the spoken result carries no link", async () => {
      const spoken = await call(owner, { phone: "+15550107777" });
      expect(spoken).toContain("sent to your Telegram");
      expect(spoken).toContain("plus 1 5 5 5 0 1 0 7 7 7 7");
      expect(spoken).not.toMatch(/https?:|\/invite\//);
      expect(tg.sent).toHaveLength(1);
      expect(tg.sent[0].chatId).toBe("100");
      const token = linkIn(tg.sent[0].text)!;
      expect(spoken).not.toContain(token);
      expect((await auditDetails("invite.create")).at(-1)).toMatchObject({ outcome: "ok", detail_json: { via: "phone" } });
    });

    it("emails it when asked, and an admin's goes to the admin's own chat", async () => {
      const byEmail = await call(owner, { phone: "+15550108888", deliver: "email" });
      expect(byEmail).toContain("sent to your email");
      expect(mail.messages.map((m) => m.to)).toEqual(["owner@example.com"]);
      expect(tg.sent).toHaveLength(0);
      await call(admin, { phone: "+15550108889" });
      expect(tg.sent.map((m) => m.chatId)).toEqual(["200"]);
    });

    it("refuses a member caller and a bad number, saying why", async () => {
      expect(await call(member, { phone: "+15550109999" })).toBe("No invite was sent: Only the owner and admins can invite people.");
      expect(await call(owner, { phone: "555" })).toContain("international format");
      expect(tg.sent).toHaveLength(0);
    });
  });

  describe("the public app", () => {
    let server: Server;
    let base: string;
    const webhook: string[] = [];

    beforeAll(async () => {
      const stub = express.Router();
      stub.get("/:token", (_req, res) => res.send("ok"));
      const vapi = express.Router();
      vapi.post("/vapi", (_req, res) => {
        webhook.push("hit");
        res.json({});
      });
      const app = createPublicApp({
        approvals: stub,
        portal: stub,
        accounts: createAccountsHttp(accounts, { invites, channels, surface: "public", trustedOrigins: () => [PUBLIC] }),
        vapi,
      });
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server?.close(resolve));
    });

    let ip = 1;
    const send = async (method: string, path: string, opts: { form?: Record<string, string>; cookie?: string | null; origin?: string | null } = {}) => {
      const headers: Record<string, string> = { "x-forwarded-for": `10.9.0.${ip++ % 250}`, accept: "text/html" };
      if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${opts.cookie}`;
      const origin = opts.origin === undefined ? PUBLIC : opts.origin;
      if (origin) headers.origin = origin;
      if (opts.form) headers["content-type"] = "application/x-www-form-urlencoded";
      const res = await fetch(`${base}${path}`, { method, headers, body: opts.form ? new URLSearchParams(opts.form).toString() : undefined, redirect: "manual" });
      const sid = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
      return { status: res.status, body: await res.text(), location: res.headers.get("location"), cookie: sid ? sid.slice(SESSION_COOKIE.length + 1).split(";")[0] : null };
    };

    it("serves the sign-up pages and 404s every panel route, signed in or not", async () => {
      const { url } = await invites.create(owner, { role: "member", phone: "+15550110000" }, "panel", META);
      expect(url.startsWith(`${PUBLIC}/invite/`)).toBe(true);
      expect((await send("GET", new URL(url).pathname)).status).toBe(200);
      expect((await send("GET", "/login")).status).toBe(200);
      const signedIn = await send("POST", "/login", { form: { username: "mia", password: PASSWORD } });
      expect(signedIn.status).toBe(303);
      expect(signedIn.location).toBe("/account");
      for (const path of ["/", "/monitor/api/overview", "/monitor/api/system", "/settings/api", "/admin/api/users", "/api/status", "/events"]) {
        for (const cookie of [null, signedIn.cookie]) {
          expect({ path, status: (await send("GET", path, { cookie })).status }).toEqual({ path, status: 404 });
        }
      }
      expect((await send("POST", "/admin/api/invites", { cookie: signedIn.cookie, form: { phone: "+15550110001" } })).status).toBe(404);
      expect((await send("GET", "/account", { cookie: signedIn.cookie })).body).not.toContain("Back to the console");
    });

    it("lands a sign-in on /account whatever next says, and accepts only the public origin besides its own", async () => {
      const toConsole = await send("POST", "/login", { form: { username: "mia", password: PASSWORD, next: "/" } });
      expect(toConsole.location).toBe("/account");
      const evil = await send("POST", "/login", { form: { username: "mia", password: PASSWORD }, origin: "https://evil.example" });
      expect(evil.status).toBe(403);
      expect(evil.cookie).toBeNull();
      expect((await send("POST", "/login", { form: { username: "mia", password: PASSWORD }, origin: base })).status).toBe(303);
    });

    it("lets the Vapi webhook through with no Origin", async () => {
      expect((await send("POST", "/vapi", { origin: null })).status).toBe(200);
      expect(webhook).toHaveLength(1);
    });

    it("takes an invite through sign-up, sign-in and the account page", async () => {
      const { url } = await invites.create(owner, { role: "member", phone: "+15550110002" }, "panel", META);
      const path = new URL(url).pathname;
      const accepted = await send("POST", path, { form: { username: "newbie", password: PASSWORD } });
      expect(accepted.status).toBe(303);
      expect(accepted.location).toBe("/account");
      expect((await send("GET", "/account", { cookie: accepted.cookie })).body).toContain("newbie");
      expect((await send("POST", path, { form: { username: "again", password: PASSWORD } })).status).toBe(410);
      const login = await send("POST", "/login", { form: { username: "newbie", password: PASSWORD } });
      expect(login.location).toBe("/account");
      expect((await send("GET", "/account", { cookie: login.cookie })).status).toBe(200);
    });

    it("confirms an email by link, one change waiting at a time, and lets an admin get invites there", async () => {
      const ada = await send("POST", "/login", { form: { username: "ada", password: PASSWORD } });
      expect((await send("POST", "/account/email", { cookie: ada.cookie, form: { email: "Ada@Example.com" } })).status).toBe(200);
      expect((await send("POST", "/account/email", { cookie: ada.cookie, form: { email: "ada@work.example" } })).status).toBe(200);
      const [first, second] = mail.messages.map((m) => /\/account\/email\/confirm\/([A-Za-z0-9_-]+)/.exec(m.text)![1]);
      expect(mail.messages.map((m) => m.to)).toEqual(["ada@example.com", "ada@work.example"]);
      expect(mail.messages[1].text).toContain(`${PUBLIC}/account/email/confirm/`);
      // A GET only asks; the first link was replaced by the second.
      expect((await send("GET", `/account/email/confirm/${second}`)).body).toContain("Confirm");
      expect((await channels.reachOf(admin.id)).email).toBeNull();
      expect((await send("POST", `/account/email/confirm/${first}`)).status).toBe(410);
      expect((await send("POST", `/account/email/confirm/${second}`)).status).toBe(200);
      expect((await channels.reachOf(admin.id)).email).toBe("ada@work.example");
      expect((await send("POST", `/account/email/confirm/${second}`)).status).toBe(410);

      // The same address for someone else: refused when asked.
      const mia = await send("POST", "/login", { form: { username: "mia", password: PASSWORD } });
      expect((await send("POST", "/account/email", { cookie: mia.cookie, form: { email: "ada@work.example" } })).status).toBe(409);

      mail.messages.length = 0;
      const sent = await send("POST", "/account/invite", { cookie: ada.cookie, form: { phone: "+15550110003", deliver: "email" } });
      expect(sent.status).toBe(200);
      expect(sent.body).toContain("sent to your email");
      expect(sent.body).not.toContain("/invite/");
      expect(mail.messages.map((m) => m.to)).toEqual(["ada@work.example"]);
      expect(linkIn(mail.messages[0].text)).not.toBeNull();
    });

    it("sends an invite from /account to the requester's Telegram, or shows it", async () => {
      const olivia = await send("POST", "/login", { form: { username: "olivia", password: PASSWORD } });
      const toTelegram = await send("POST", "/account/invite", { cookie: olivia.cookie, form: { phone: "+15550110004", role: "member", deliver: "telegram" } });
      expect(toTelegram.body).toContain("sent to your Telegram");
      expect(tg.sent.map((m) => m.chatId)).toEqual(["100"]);
      const shown = await send("POST", "/account/invite", { cookie: olivia.cookie, form: { phone: "+15550110005", role: "member" } });
      expect(shown.body).toContain(`${PUBLIC}/invite/`);
    });
  });

  it("builds the admin API's invite URL on the public base, not the request's host", async () => {
    const app = express();
    app.set("trust proxy", "loopback");
    const http = createAccountsHttp(accounts, { invites, channels });
    app.use(http.sameOrigin, http.router, http.guard);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const login = await accounts.login({ username: "olivia", password: PASSWORD }, META);
      if (login.kind !== "ok") throw new Error(login.kind);
      const res = await fetch(`${base}/admin/api/invites`, {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${login.token}`, origin: base, "content-type": "application/json" },
        body: JSON.stringify({ role: "member", phone: "+15550110006" }),
      });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { url: string }).url.startsWith(`${PUBLIC}/invite/`)).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
