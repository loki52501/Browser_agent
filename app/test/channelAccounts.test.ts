import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChannelAccounts } from "../src/accounts/channels";
import { createAccountsHttp, SESSION_COOKIE } from "../src/accounts/http";
import { InviteLinks } from "../src/accounts/invites";
import { Accounts } from "../src/accounts/service";
import { hashPasscode } from "../src/auth/crypto";
import type { User, UserId } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { createPgStores, type PgStores } from "../src/model/store/pgStore";
import { freshSchema, pgAvailable, pgTestUrl } from "./pgTestDb";

const MINUTE = 60_000;
const META = { ip: "10.9.0.1", userAgent: null };

describe.skipIf(!pgAvailable)("phone checks and Telegram links (P4 rules)", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let stores: PgStores;
  let store: AccountsStore;
  let accounts: Accounts;
  let channels: ChannelAccounts;
  let nowMs = Date.parse("2026-12-09T12:00:00Z");
  let seq = 0;
  /** Each call the fake Vapi placed: the number and the code it read. */
  let calls: Array<{ phone: string; code: string }> = [];
  let callsFail = false;

  const now = () => new Date(nowMs);

  /** A new active member with this phone (unverified). */
  async function member(phone?: string): Promise<User> {
    seq += 1;
    const { rows } = await db.pool.query<{ id: string }>(
      `INSERT INTO users (username, phone_e164, password_hash, role, status) VALUES ($1, $2, $3, 'member', 'active') RETURNING id`,
      [`member${seq}`, phone ?? `+1555020${String(seq).padStart(4, "0")}`, await hashPasscode("x")],
    );
    return userOf(rows[0].id as UserId);
  }

  async function userOf(id: UserId): Promise<User> {
    return (await store.credentials(id))!.user;
  }

  async function auditRows(action: string): Promise<Array<{ outcome: string; user_id: string | null; target: string | null; detail_json: Record<string, unknown> }>> {
    const { rows } = await db.pool.query(`SELECT outcome, user_id, target, detail_json FROM audit_log WHERE action = $1 ORDER BY id`, [action]);
    return rows;
  }

  const lastCode = () => calls.at(-1)!.code;
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

  beforeAll(async () => {
    db = await freshSchema("channel_accounts");
    await runMigrations(db.pool);
    // The app's own connection: the RLS role (migration 010), so the new table's grants are exercised.
    stores = createPgStores({ connectionString: pgTestUrl, options: `-c search_path=${db.schema},public` });
    store = new AccountsStore(stores.allPool);
    accounts = new Accounts({ store, encryptionKey: "k", now });
    channels = new ChannelAccounts({
      store,
      audit: (entry) => accounts.audit(entry),
      callCode: async (phone, code) => {
        if (callsFail) return { placed: false, error: "HTTP 400" };
        calls.push({ phone, code });
        return { placed: true, vapiCallId: `call-${calls.length}-${seq}` };
      },
      now,
    });
  });

  beforeEach(() => {
    calls = [];
    callsFail = false;
    nowMs += 2 * 60 * MINUTE;
  });

  afterAll(async () => {
    await stores?.close();
    await db?.drop();
  });

  describe("phone check by call", () => {
    it("calls the user's number with a 6-digit code, and only that code verifies it", async () => {
      const user = await member();
      expect(await channels.startPhoneCheck(user, META)).toMatchObject({ kind: "calling" });
      expect(calls).toEqual([{ phone: user.phone, code: expect.stringMatching(/^\d{6}$/) }]);

      expect(await channels.confirmPhone(user, wrong(lastCode()), META)).toBe("wrong_code");
      expect((await userOf(user.id)).phoneVerifiedAt).toBeNull();
      expect(await channels.userOfCaller(user.phone!)).toBeNull();

      expect(await channels.confirmPhone(user, ` ${lastCode().slice(0, 3)} ${lastCode().slice(3)} `, META)).toBe("verified");
      expect((await userOf(user.id)).phoneVerifiedAt).not.toBeNull();
      expect(await channels.userOfCaller(user.phone!)).toBe(user.id);
      // Used once: the same code does nothing more.
      expect(await channels.confirmPhone(user, lastCode(), META)).toBe("no_check");

      const { rows } = await db.pool.query(`SELECT code_hash FROM phone_checks WHERE user_id = $1`, [user.id]);
      expect(rows[0].code_hash).not.toContain(lastCode());
      expect((await auditRows("phone.verify")).filter((r) => r.user_id === user.id).map((r) => r.outcome)).toEqual(["fail", "ok", "fail"]);
      expect((await auditRows("phone.verify.call")).filter((r) => r.user_id === user.id)).toEqual([
        expect.objectContaining({ outcome: "ok", target: user.phone }),
      ]);
    });

    it("gives a code 5 tries, then even the right code is refused", async () => {
      const user = await member();
      await channels.startPhoneCheck(user, META);
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await channels.confirmPhone(user, wrong(lastCode()), META));
      expect(results).toEqual(["wrong_code", "wrong_code", "wrong_code", "wrong_code", "too_many_tries"]);
      expect(await channels.confirmPhone(user, lastCode(), META)).toBe("too_many_tries");
      expect((await userOf(user.id)).phoneVerifiedAt).toBeNull();
    });

    it("expires a code after 10 minutes", async () => {
      const user = await member();
      await channels.startPhoneCheck(user, META);
      nowMs += 10 * MINUTE + 1000;
      expect(await channels.confirmPhone(user, lastCode(), META)).toBe("no_check");
      expect((await userOf(user.id)).phoneVerifiedAt).toBeNull();
    });

    it("calls a user at most 3 times an hour, failed calls included, then lets them again", async () => {
      const user = await member();
      callsFail = true;
      expect(await channels.startPhoneCheck(user, META)).toEqual({ kind: "call_failed" });
      callsFail = false;
      await channels.startPhoneCheck(user, META);
      nowMs += 20 * MINUTE;
      await channels.startPhoneCheck(user, META);
      const refused = await channels.startPhoneCheck(user, META);
      expect(refused).toEqual({ kind: "throttled", retryAfterSeconds: 40 * 60 });
      expect(calls).toHaveLength(2);
      expect((await auditRows("phone.verify.call")).filter((r) => r.user_id === user.id).map((r) => r.outcome)).toEqual(["fail", "ok", "ok", "denied"]);
      nowMs += 40 * MINUTE + 1000;
      expect(await channels.startPhoneCheck(user, META)).toMatchObject({ kind: "calling" });
    });

    it("calls one number at most 3 times an hour, whoever asks", async () => {
      const phone = "+15550309999";
      const first = await member(phone);
      for (let i = 0; i < 3; i++) await channels.startPhoneCheck(first, META);
      // The first user moves off the number and a second user takes it.
      expect(await store.setPhone(first.id, "+15550308888")).toBe(true);
      const second = await member(phone);
      expect(await channels.startPhoneCheck(second, META)).toMatchObject({ kind: "throttled" });
      expect(calls.filter((c) => c.phone === phone)).toHaveLength(3);
    });

    it("unverifies a changed number, and a code read to the old number cannot verify the new one", async () => {
      const user = await member();
      const signedIn = { user, session: {} as never };
      await channels.startPhoneCheck(user, META);
      expect(await channels.confirmPhone(user, lastCode(), META)).toBe("verified");
      const oldPhone = user.phone!;

      expect(await accounts.changePhone(signedIn, "+15550407777", META)).toBe(true);
      const moved = await userOf(user.id);
      expect(moved.phoneVerifiedAt).toBeNull();
      expect(await channels.userOfCaller(oldPhone)).toBeNull();
      expect(await channels.userOfCaller("+15550407777")).toBeNull();

      // A call to the new number, then the number changes again before the code is typed.
      await channels.startPhoneCheck(moved, META);
      const code = lastCode();
      await accounts.changePhone(signedIn, "+15550406666", META);
      expect(await channels.confirmPhone(await userOf(user.id), code, META)).toBe("no_check");
      expect((await userOf(user.id)).phoneVerifiedAt).toBeNull();
    });

    it("names no one for an unverified number, a disabled user's number, or a number that is not one", async () => {
      const user = await member();
      expect(await channels.userOfCaller(user.phone!)).toBeNull();
      await channels.startPhoneCheck(user, META);
      await channels.confirmPhone(user, lastCode(), META);
      expect(await channels.userOfCaller(user.phone!)).toBe(user.id);
      await store.setStatus(user.id, "disabled");
      expect(await channels.userOfCaller(user.phone!)).toBeNull();
      expect(await channels.userOfCaller("anonymous")).toBeNull();
    });
  });

  describe("Telegram /link", () => {
    it("links a chat with a one-time code shown on the account page, and the code works once", async () => {
      const user = await member();
      const { code, expiresAt } = await channels.telegramCode(user, META);
      expect(code).toMatch(/^[A-Z2-9]{10}$/);
      expect(expiresAt.getTime() - nowMs).toBe(10 * MINUTE);

      expect(await channels.userOfChat("4001")).toBeNull();
      expect(await channels.linkTelegram("4001", `${code.slice(0, 5).toLowerCase()}-${code.slice(5)}`)).toBe("linked");
      expect(await channels.userOfChat("4001")).toBe(user.id);
      expect(await channels.reachOf(user.id)).toEqual({ telegramChatId: "4001", phone: null, email: null });
      expect(await channels.linkTelegram("4002", code)).toBe("invalid");
      expect(await channels.userOfChat("4002")).toBeNull();

      const { rows } = await db.pool.query(`SELECT code_hash FROM telegram_link_codes WHERE user_id = $1`, [user.id]);
      expect(rows[0].code_hash).not.toContain(code);
      expect((await auditRows("telegram.link")).filter((r) => r.target === "4001")).toEqual([
        expect.objectContaining({ outcome: "ok", user_id: user.id }),
      ]);
      expect((await auditRows("telegram.code")).filter((r) => r.user_id === user.id)).toHaveLength(1);
    });

    it("expires a code after 10 minutes", async () => {
      const user = await member();
      const { code } = await channels.telegramCode(user, META);
      nowMs += 10 * MINUTE + 1000;
      expect(await channels.linkTelegram("4101", code)).toBe("invalid");
      expect(await channels.userOfChat("4101")).toBeNull();
    });

    it("keeps a chat with the account that linked it; the other user's code still works elsewhere", async () => {
      const first = await member();
      const second = await member();
      expect(await channels.linkTelegram("4201", (await channels.telegramCode(first, META)).code)).toBe("linked");
      const code = (await channels.telegramCode(second, META)).code;
      expect(await channels.linkTelegram("4201", code)).toBe("chat_taken");
      expect(await channels.userOfChat("4201")).toBe(first.id);
      expect(await channels.linkTelegram("4202", code)).toBe("linked");
      expect(await channels.userOfChat("4202")).toBe(second.id);
      expect(await channels.linkTelegram("4201", (await channels.telegramCode(first, META)).code)).toBe("already_linked");
    });

    it("moves a user to the new chat they link, and unlinks", async () => {
      const user = await member();
      await channels.linkTelegram("4301", (await channels.telegramCode(user, META)).code);
      expect(await channels.linkTelegram("4302", (await channels.telegramCode(user, META)).code)).toBe("linked");
      expect(await channels.userOfChat("4301")).toBeNull();
      expect(await channels.userOfChat("4302")).toBe(user.id);
      expect(await channels.unlinkTelegram(await userOf(user.id), META)).toBe(true);
      expect(await channels.userOfChat("4302")).toBeNull();
      expect(await channels.unlinkTelegram(await userOf(user.id), META)).toBe(false);
    });

    it("backs off a chat that keeps sending wrong codes", async () => {
      const user = await member();
      const { code } = await channels.telegramCode(user, META);
      const outcomes = [];
      for (let i = 0; i < 6; i++) outcomes.push(await channels.linkTelegram("4401", "AAAAAAAAAA"));
      expect(outcomes).toEqual(Array(6).fill("invalid"));
      expect(await channels.linkTelegram("4401", code)).toBe("throttled");
      expect(await channels.userOfChat("4401")).toBeNull();
      nowMs += 2000;
      expect(await channels.linkTelegram("4401", code)).toBe("linked");
    });

    it("refuses a disabled user's chat", async () => {
      const user = await member();
      await channels.linkTelegram("4501", (await channels.telegramCode(user, META)).code);
      await store.setStatus(user.id, "disabled");
      expect(await channels.userOfChat("4501")).toBeNull();
      expect(await channels.reachOf(user.id)).toEqual({ telegramChatId: null, phone: null, email: null });
    });
  });

  it("audits a stranger chat and a stranger call once each", async () => {
    expect(await channels.strangerChat("4601")).toBe(true);
    expect(await channels.strangerChat("4601")).toBe(false);
    await channels.strangerCall("vapi-call-9", "+15550990000");
    await channels.strangerCall("vapi-call-9", "+15550990000");
    expect((await auditRows("telegram.unknown_chat")).filter((r) => r.target === "4601")).toEqual([
      expect.objectContaining({ outcome: "denied", user_id: null }),
    ]);
    expect((await auditRows("caller.unknown")).filter((r) => r.target === "+15550990000")).toEqual([
      expect.objectContaining({ outcome: "denied", user_id: null, detail_json: { call: "vapi-call-9" } }),
    ]);
  });

  describe("on /account", () => {
    let server: Server;
    let base: string;

    beforeAll(async () => {
      const app = express();
      app.set("trust proxy", "loopback");
      const http = createAccountsHttp(accounts, { channels, invites: new InviteLinks({ accounts, userOf: async (id) => (await store.credentials(id))?.user ?? null, publicBaseUrl: () => "https://agent.example" }) });
      app.use(http.sameOrigin, http.router, http.guard);
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server?.close(resolve));
    });

    async function signIn(user: User): Promise<string> {
      const result = await accounts.login({ username: user.username, password: "x" }, META);
      if (result.kind !== "ok") throw new Error(`sign-in failed: ${result.kind}`);
      return result.token;
    }

    const post = async (cookie: string, path: string, form: Record<string, string> = {}) => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${cookie}`, origin: base, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
        redirect: "manual",
      });
      return { status: res.status, body: await res.text() };
    };

    it("verifies the signed-in user's number by call and code, and shows a /link code for Telegram", async () => {
      const user = await member();
      const cookie = await signIn(user);
      const page = await fetch(`${base}/account`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
      expect(await page.text()).toContain("Call me with a code");

      const calling = await post(cookie, "/account/phone/verify");
      expect(calling.status).toBe(200);
      expect(calls).toEqual([{ phone: user.phone, code: expect.stringMatching(/^\d{6}$/) }]);
      expect((await post(cookie, "/account/phone/confirm", { code: wrong(lastCode()) })).status).toBe(401);
      const verified = await post(cookie, "/account/phone/confirm", { code: lastCode() });
      expect(verified.status).toBe(200);
      expect(verified.body).toContain("(verified)");
      expect(verified.body).not.toContain("Call me with a code");

      const shown = await post(cookie, "/account/telegram/code");
      const code = /\/link ([A-Z2-9]{10})/.exec(shown.body)?.[1];
      expect(code).toBeDefined();
      expect(await channels.linkTelegram("4701", code!)).toBe("linked");
      const linked = await fetch(`${base}/account`, { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
      expect(await linked.text()).toContain("Linked to chat 4701");
      expect((await post(cookie, "/account/telegram/unlink")).status).toBe(200);
      expect(await channels.userOfChat("4701")).toBeNull();
    });

    it("refuses a fourth call in an hour with 429, and a cross-site post", async () => {
      const user = await member();
      const cookie = await signIn(user);
      for (let i = 0; i < 3; i++) expect((await post(cookie, "/account/phone/verify")).status).toBe(200);
      const fourth = await post(cookie, "/account/phone/verify");
      expect(fourth.status).toBe(429);
      expect(calls).toHaveLength(3);
      const crossSite = await fetch(`${base}/account/phone/verify`, {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${cookie}`, origin: "https://evil.example" },
        redirect: "manual",
      });
      expect(crossSite.status).toBe(403);
    });
  });

  it("keeps the owner's chat and number from the environment as the owner's, once", async () => {
    const owner = await store.updateOwner({ username: "olivia", phone: "+15550100000", passwordHash: await hashPasscode("x") });
    expect(owner.phoneVerifiedAt).toBeNull();
    const done = await channels.adoptOwnerChannels({ telegramChatId: "123456789", phone: "+1 555 010 0000" });
    expect(done).toHaveLength(2);
    expect(await channels.userOfChat("123456789")).toBe(owner.id);
    expect(await channels.userOfCaller("+15550100000")).toBe(owner.id);
    expect(await channels.adoptOwnerChannels({ telegramChatId: "123456789", phone: "+15550100000" })).toEqual([]);
    // A different number in the environment is not the owner's.
    expect(await channels.adoptOwnerChannels({ phone: "+15550100001" })).toEqual([]);
    expect(await channels.userOfCaller("+15550100001")).toBeNull();
    expect((await auditRows("telegram.link")).filter((r) => r.user_id === owner.id)).toEqual([
      expect.objectContaining({ outcome: "ok", target: "123456789", detail_json: { via: "TELEGRAM_CHAT_ID" } }),
    ]);
  });
});
