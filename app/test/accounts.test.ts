import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAccountsHttp, SESSION_COOKIE } from "../src/accounts/http";
import { InviteLinks } from "../src/accounts/invites";
import { Accounts } from "../src/accounts/service";
import { encryptSecret, generateTotpCode, generateTotpSecretBase32, hashPasscode, hashToken } from "../src/auth/crypto";
import type { User } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { freshSchema, pgAvailable } from "./pgTestDb";

const KEY = "accounts-test-key";
const PASSWORD = "plum-tractor-violet-81";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe.skipIf(!pgAvailable)("accounts over HTTP (P2 rules)", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let server: Server;
  let base: string;
  let accounts: Accounts;
  let owner: User;
  let ownerTotp: string;
  let nowMs = Date.parse("2026-12-09T12:00:00Z");
  let ipCounter = 1;
  let seq = 0;

  const freshIp = () => `10.1.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

  interface Reply {
    status: number;
    body: string;
    cookie: string | null;
    setCookie: string[];
    location: string | null;
    retryAfter: string | null;
  }

  async function send(
    method: string,
    path: string,
    opts: { form?: Record<string, string>; json?: unknown; cookie?: string | null; origin?: string | null; ip?: string; accept?: string } = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = { "x-forwarded-for": opts.ip ?? "10.0.0.1", accept: opts.accept ?? "application/json" };
    if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${opts.cookie}`;
    const origin = opts.origin === undefined ? base : opts.origin;
    if (origin) headers.origin = origin;
    let body: string | undefined;
    if (opts.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(opts.form).toString();
    } else if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    const res = await fetch(`${base}${path}`, { method, headers, body, redirect: "manual" });
    const setCookie = res.headers.getSetCookie();
    const sid = setCookie.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    return {
      status: res.status,
      body: await res.text(),
      cookie: sid ? sid.slice(SESSION_COOKIE.length + 1).split(";")[0] || null : null,
      setCookie,
      location: res.headers.get("location"),
      retryAfter: res.headers.get("retry-after"),
    };
  }

  const login = (username: string, password: string, opts: { totp?: string; cookie?: string | null; ip?: string } = {}) =>
    send("POST", "/login", { form: { username, password, totp: opts.totp ?? "", next: "/" }, cookie: opts.cookie, ip: opts.ip ?? freshIp() });

  const ownerCode = () => generateTotpCode(ownerTotp, nowMs);

  /** A new active user of this role, invited by the owner. Admins get an authenticator, as their role requires. */
  async function newUser(role: "admin" | "member"): Promise<{ user: User; username: string; totp: string | null }> {
    seq += 1;
    const username = `${role}${seq}`;
    const { token } = await accounts.createInvite(owner, { role, phone: `+1555010${String(seq).padStart(4, "0")}`, via: "cli" }, { ip: null, userAgent: null });
    const totp = role === "admin" ? generateTotpSecretBase32() : null;
    const result = await accounts.acceptInvite(
      token,
      { username, password: PASSWORD, totpSecret: totp ?? undefined, totpCode: totp ? generateTotpCode(totp, nowMs) : undefined },
      { ip: null, userAgent: null },
    );
    if (result.kind !== "ok") throw new Error(`seeding ${role} failed: ${result.kind}`);
    return { user: result.user, username, totp };
  }

  async function signIn(u: { username: string; totp: string | null }): Promise<string> {
    const res = await login(u.username, PASSWORD, { totp: u.totp ? generateTotpCode(u.totp, nowMs) : "" });
    expect(res.status).toBe(303);
    return res.cookie!;
  }

  async function auditRows(action: string): Promise<Array<{ outcome: string; user_id: string | null; target: string | null }>> {
    const { rows } = await db.pool.query(`SELECT outcome, user_id, target FROM audit_log WHERE action = $1 ORDER BY id`, [action]);
    return rows;
  }

  beforeAll(async () => {
    db = await freshSchema("accounts_http");
    await runMigrations(db.pool);
    const store = new AccountsStore(db.pool);
    accounts = new Accounts({ store, encryptionKey: KEY, now: () => new Date(nowMs) });
    ownerTotp = generateTotpSecretBase32();
    owner = await store.updateOwner({
      username: "olivia",
      phone: "+15550100000",
      passwordHash: await hashPasscode(PASSWORD),
      totpSecretEnc: encryptSecret(ownerTotp, KEY),
    });

    const app = express();
    app.set("trust proxy", "loopback");
    const http = createAccountsHttp(accounts, { invites: new InviteLinks({ accounts, userOf: async (id) => (await store.credentials(id))?.user ?? null, publicBaseUrl: () => "https://agent.example" }) });
    app.use(http.sameOrigin, http.router, http.guard);
    app.get("/settings/api", (_req, res) => res.json({ providers: [] }));
    app.put("/settings/api/limits", (_req, res) => res.json({ ok: true }));
    app.get("/monitor/api/overview", (_req, res) => res.json({ ok: true }));
    app.get("/monitor/api/system", (_req, res) => res.json({ ok: true }));
    app.post("/api/task", (_req, res) => res.json({ action: "started_task" }));
    app.get("/", (_req, res) => res.type("html").send("<p>console</p>"));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await db?.drop();
  });

  describe("enumeration-safe login", () => {
    it("answers an unknown username exactly like a wrong password, and sets no cookie", async () => {
      const wrong = await login("olivia", "not-the-password-at-all");
      const unknown = await login("nobody-here", "not-the-password-at-all");
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(unknown.body.replace("nobody-here", "X")).toBe(wrong.body.replace("olivia", "X"));
      expect(wrong.cookie).toBeNull();
      expect(unknown.cookie).toBeNull();
    });

    it("answers a disabled account like an unknown one", async () => {
      const m = await newUser("member");
      await accounts.disable(owner, m.user.id, { ip: null, userAgent: null });
      const res = await login(m.username, PASSWORD);
      expect(res.status).toBe(401);
      expect(res.body).toContain("The username, password or code is wrong.");
    });

    it("spends an argon2 verify on unknown usernames too (dummy hash), so timing does not tell them apart", async () => {
      const time = async (username: string) => {
        const start = performance.now();
        await login(username, "not-the-password-at-all");
        return performance.now() - start;
      };
      const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      const known: number[] = [];
      const unknown: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        known.push(await time("olivia"));
        unknown.push(await time(`ghost-${i}`));
      }
      await accounts.login({ username: "olivia", password: PASSWORD, totpCode: ownerCode() }, { ip: freshIp(), userAgent: null });
      expect(median(unknown)).toBeGreaterThan(median(known) * 0.5);
    });

    it("asks for the authenticator code only after a correct password", async () => {
      const noCode = await login("olivia", PASSWORD);
      expect(noCode.status).toBe(401);
      expect(noCode.body).toContain("Enter the code from your authenticator app.");
      const badCode = await login("olivia", PASSWORD, { totp: "000000" === ownerCode() ? "111111" : "000000" });
      expect(badCode.status).toBe(401);
      expect(badCode.body).toContain("The username, password or code is wrong.");
      const ok = await login("olivia", PASSWORD, { totp: ownerCode() });
      expect(ok.status).toBe(303);
      expect(ok.location).toBe("/");
    });
  });

  describe("backoff", () => {
    it("backs off an account after 5 free failures, then lets the right password in once the wait passes", async () => {
      const m = await newUser("member");
      for (let i = 0; i < 6; i += 1) expect((await login(m.username, "wrong-password-xyz")).status).toBe(401);
      const blocked = await login(m.username, PASSWORD);
      expect(blocked.status).toBe(429);
      expect(Number(blocked.retryAfter)).toBe(1);
      nowMs += 1000;
      expect((await login(m.username, PASSWORD)).status).toBe(303);
      expect((await login(m.username, "wrong-password-xyz")).status).toBe(401);
    });

    it("doubles the wait with each further failure", async () => {
      const m = await newUser("member");
      for (let i = 0; i < 6; i += 1) await login(m.username, "wrong-password-xyz");
      nowMs += 1000;
      expect((await login(m.username, "wrong-password-xyz")).status).toBe(401);
      expect(Number((await login(m.username, PASSWORD)).retryAfter)).toBe(2);
      nowMs += 2000;
      expect((await login(m.username, PASSWORD)).status).toBe(303);
    });

    it("throttles an unknown username the same way, so 429 does not reveal that an account exists", async () => {
      for (let i = 0; i < 6; i += 1) expect((await login("never-existed", "wrong-password-xyz")).status).toBe(401);
      expect((await login("never-existed", "wrong-password-xyz")).status).toBe(429);
    });

    it("backs off one IP that tries many usernames, without touching other IPs", async () => {
      const ip = freshIp();
      for (let i = 0; i < 21; i += 1) expect((await login(`spray-${i}`, "wrong-password-xyz", { ip })).status).toBe(401);
      expect((await login("olivia", PASSWORD, { ip, totp: ownerCode() })).status).toBe(429);
      expect((await login("olivia", PASSWORD, { totp: ownerCode() })).status).toBe(303);
    });
  });

  describe("sessions", () => {
    it("sets __Host-sid HttpOnly, Secure, SameSite=Strict on / and stores only its hash", async () => {
      const res = await login("olivia", PASSWORD, { totp: ownerCode() });
      const header = res.setCookie.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!;
      expect(header).toMatch(/; HttpOnly/i);
      expect(header).toMatch(/; Secure/i);
      expect(header).toMatch(/; SameSite=Strict/i);
      expect(header).toMatch(/; Path=\//i);
      expect(header).not.toMatch(/Domain=/i);
      const { rows } = await db.pool.query(`SELECT count(*) FILTER (WHERE token_hash = $1)::int AS raw, count(*) FILTER (WHERE token_hash = $2)::int AS hashed FROM sessions`, [res.cookie, hashToken(res.cookie!)]);
      expect(rows[0]).toEqual({ raw: 0, hashed: 1 });
    });

    it("rotates the session id on login: the cookie the browser had stops working", async () => {
      const first = (await login("olivia", PASSWORD, { totp: ownerCode() })).cookie!;
      expect((await send("GET", "/monitor/api/overview", { cookie: first })).status).toBe(200);
      const second = await login("olivia", PASSWORD, { totp: ownerCode(), cookie: first });
      expect(second.cookie).not.toBe(first);
      expect((await send("GET", "/monitor/api/overview", { cookie: first })).status).toBe(401);
      expect((await send("GET", "/monitor/api/overview", { cookie: second.cookie })).status).toBe(200);
    });

    it("ends a user's sessions when their role changes, so the next session carries the new role", async () => {
      const a = await newUser("admin");
      const adminCookie = await signIn(a);
      expect((await send("GET", "/monitor/api/system", { cookie: adminCookie })).status).toBe(200);
      const ownerCookie = await signIn({ username: "olivia", totp: ownerTotp });
      const changed = await send("PUT", `/admin/api/users/${a.user.id}/role`, { json: { role: "member" }, cookie: ownerCookie });
      expect(changed.status).toBe(200);
      expect((await send("GET", "/monitor/api/system", { cookie: adminCookie })).status).toBe(401);
      const asMember = await signIn(a);
      expect((await send("GET", "/monitor/api/system", { cookie: asMember })).status).toBe(403);
    });

    it("ends after 7 days idle", async () => {
      const cookie = await signIn({ username: "olivia", totp: ownerTotp });
      nowMs += 7 * DAY - MINUTE;
      expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(200);
      nowMs += 7 * DAY - MINUTE;
      expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(200);
      nowMs += 7 * DAY + MINUTE;
      expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(401);
    });

    it("ends 30 days after login even when used every day", async () => {
      const cookie = await signIn({ username: "olivia", totp: ownerTotp });
      for (let day = 1; day < 30; day += 1) {
        nowMs += DAY;
        expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(200);
      }
      nowMs += DAY;
      expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(401);
    });

    it("logs out: the cookie is revoked server-side, not just cleared", async () => {
      const cookie = await signIn({ username: "olivia", totp: ownerTotp });
      const out = await send("POST", "/logout", { cookie });
      expect(out.status).toBe(303);
      expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(401);
      expect((await auditRows("logout")).at(-1)).toMatchObject({ outcome: "ok", user_id: owner.id });
    });

    it("lets a user revoke another of their sessions", async () => {
      const keep = await signIn({ username: "olivia", totp: ownerTotp });
      const other = await signIn({ username: "olivia", totp: ownerTotp });
      const { rows } = await db.pool.query(`SELECT id FROM sessions WHERE token_hash = $1`, [hashToken(other)]);
      expect((await send("POST", `/account/sessions/${rows[0].id}/revoke`, { cookie: keep })).status).toBe(200);
      expect((await send("GET", "/monitor/api/overview", { cookie: other })).status).toBe(401);
      expect((await send("GET", "/monitor/api/overview", { cookie: keep })).status).toBe(200);
    });
  });

  describe("CSRF origin check", () => {
    it("refuses a state-changing request from another origin or with no Origin, even with a valid session", async () => {
      const cookie = await signIn({ username: "olivia", totp: ownerTotp });
      expect((await send("POST", "/api/task", { json: { goal: "x" }, cookie, origin: "https://evil.example" })).status).toBe(403);
      expect((await send("POST", "/api/task", { json: { goal: "x" }, cookie, origin: null })).status).toBe(403);
      expect((await send("POST", "/api/task", { json: { goal: "x" }, cookie })).status).toBe(200);
      await vi.waitFor(async () => expect((await auditRows("csrf")).length).toBeGreaterThanOrEqual(2));
    });

    it("accepts a browser's own form post that carries Origin: null only when Sec-Fetch-Site says same-origin", async () => {
      const post = (site: string) =>
        fetch(`${base}/login`, {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: "null", "sec-fetch-site": site, "x-forwarded-for": freshIp() },
          body: new URLSearchParams({ username: "olivia", password: PASSWORD, totp: ownerCode() }).toString(),
        });
      expect((await post("cross-site")).status).toBe(403);
      expect((await post("same-origin")).status).toBe(303);
    });

    it("refuses a cross-origin login (login CSRF) but lets cross-origin reads through to the session check", async () => {
      const res = await send("POST", "/login", { form: { username: "olivia", password: PASSWORD, totp: ownerCode() }, origin: "https://evil.example" });
      expect(res.status).toBe(403);
      expect(res.cookie).toBeNull();
      const cookie = await signIn({ username: "olivia", totp: ownerTotp });
      expect((await send("GET", "/monitor/api/overview", { cookie, origin: "https://evil.example" })).status).toBe(200);
    });
  });

  describe("roles", () => {
    it("sends a signed-out page load to the login page and answers an API call 401", async () => {
      const page = await send("GET", "/settings", { accept: "text/html" });
      expect(page.status).toBe(303);
      expect(page.location).toBe("/login?next=%2Fsettings");
      expect((await send("GET", "/settings/api")).status).toBe(401);
    });

    it("lets a member run tasks and read their own monitor, but not settings or the process-wide monitor pages", async () => {
      const m = await newUser("member");
      const cookie = await signIn(m);
      expect((await send("GET", "/settings/api", { cookie })).status).toBe(403);
      expect((await send("PUT", "/settings/api/limits", { json: {}, cookie })).status).toBe(403);
      expect((await send("GET", "/monitor/api/system", { cookie })).status).toBe(403);
      expect((await send("GET", "/monitor/api/overview", { cookie })).status).toBe(200);
      expect((await send("POST", "/api/task", { json: { goal: "x" }, cookie })).status).toBe(200);
      expect((await send("GET", "/account", { cookie, accept: "text/html" })).status).toBe(200);
      await vi.waitFor(async () => {
        const denied = await auditRows("access");
        expect(denied.filter((r) => r.user_id === m.user.id).map((r) => r.outcome)).toEqual(["denied", "denied", "denied"]);
      });
    });

    it("lets an admin read settings and every monitor page, and run tasks", async () => {
      const cookie = await signIn(await newUser("admin"));
      expect((await send("GET", "/settings/api", { cookie })).status).toBe(200);
      expect((await send("GET", "/monitor/api/system", { cookie })).status).toBe(200);
      expect((await send("POST", "/api/task", { json: { goal: "x" }, cookie })).status).toBe(200);
    });

    it("keeps members from inviting and admins from inviting admins", async () => {
      const member = await signIn(await newUser("member"));
      expect((await send("POST", "/admin/api/invites", { json: { role: "member", phone: "+15550199999" }, cookie: member })).status).toBe(403);
      const admin = await signIn(await newUser("admin"));
      const res = await send("POST", "/admin/api/invites", { json: { role: "admin", phone: "+15550199998" }, cookie: admin });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).field).toBe("role");
    });
  });

  describe("step-up re-auth on settings", () => {
    it("needs a password or code within 10 minutes to change settings; reads stay open", async () => {
      const a = await newUser("admin");
      const cookie = await signIn(a);
      nowMs += 5 * MINUTE;
      expect((await send("PUT", "/settings/api/limits", { json: {}, cookie })).status).toBe(200);
      nowMs += 6 * MINUTE;
      const stale = await send("PUT", "/settings/api/limits", { json: {}, cookie });
      expect(stale.status).toBe(401);
      expect(JSON.parse(stale.body)).toMatchObject({ error: "reauth_required", reauth: "/account/reauth" });
      expect((await send("GET", "/settings/api", { cookie })).status).toBe(200);
      expect((await send("POST", "/admin/api/invites", { json: { role: "member", phone: "+15550188888" }, cookie })).status).toBe(401);

      expect((await send("POST", "/account/reauth", { form: { password: "wrong-password-xyz", next: "/settings" }, cookie })).status).toBe(401);
      const reauth = await send("POST", "/account/reauth", { form: { totp: generateTotpCode(a.totp!, nowMs), next: "/settings" }, cookie });
      expect(reauth.status).toBe(303);
      expect(reauth.location).toBe("/settings");
      expect((await send("PUT", "/settings/api/limits", { json: {}, cookie })).status).toBe(200);
      await vi.waitFor(async () => {
        const changes = (await auditRows("settings.change")).filter((r) => r.user_id === a.user.id);
        expect(changes.map((r) => r.outcome)).toEqual(["ok", "ok"]);
      });
    });
  });

  describe("invites", () => {
    it("turns an admin's member invite into an account with a session, once", async () => {
      const admin = await signIn(await newUser("admin"));
      const created = await send("POST", "/admin/api/invites", { json: { role: "member", phone: "+1 (555) 017-7777" }, cookie: admin });
      expect(created.status).toBe(201);
      const { url, phone, role } = JSON.parse(created.body);
      expect({ phone, role }).toEqual({ phone: "+15550177777", role: "member" });
      const path = new URL(url).pathname;
      expect((await send("GET", path, { accept: "text/html" })).status).toBe(200);
      const weak = await send("POST", path, { form: { username: "newbie", password: "password1234" } });
      expect(weak.status).toBe(400);
      const ok = await send("POST", path, { form: { username: "Newbie", password: PASSWORD } });
      expect(ok.status).toBe(303);
      expect(ok.location).toBe("/account");
      expect((await send("GET", "/account", { cookie: ok.cookie, accept: "text/html" })).body).toContain("newbie");
      expect((await send("POST", path, { form: { username: "newbie2", password: PASSWORD } })).status).toBe(410);
      expect((await auditRows("invite.accept")).length).toBeGreaterThan(0);
    });

    it("makes an admin invite enrol an authenticator", async () => {
      const ownerCookie = await signIn({ username: "olivia", totp: ownerTotp });
      const { url } = JSON.parse((await send("POST", "/admin/api/invites", { json: { role: "admin", phone: "+15550166666" }, cookie: ownerCookie })).body);
      const path = new URL(url).pathname;
      const page = await send("GET", path, { accept: "text/html" });
      const secret = /name="totp_secret" value="([A-Z2-7]+)"/.exec(page.body)![1];
      expect((await send("POST", path, { form: { username: "second-admin", password: PASSWORD } })).status).toBe(400);
      const ok = await send("POST", path, { form: { username: "second-admin", password: PASSWORD, totp_secret: secret, totp: generateTotpCode(secret, nowMs) } });
      expect(ok.status).toBe(303);
      expect((await login("second-admin", PASSWORD)).body).toContain("Enter the code from your authenticator app.");
    });
  });

  it("never redirects off-site after login, and answers ids that are not UUIDs with 404", async () => {
    for (const next of ["//evil.example/x", "https://evil.example", "/\\evil.example", "/\t/evil.example"]) {
      const res = await send("POST", "/login", { form: { username: "olivia", password: PASSWORD, totp: ownerCode(), next }, ip: freshIp() });
      expect({ next, location: res.location }).toEqual({ next, location: "/" });
    }
    const cookie = await signIn({ username: "olivia", totp: ownerTotp });
    expect((await send("PUT", "/admin/api/users/not-a-uuid/role", { json: { role: "member" }, cookie })).status).toBe(404);
    expect((await send("POST", "/account/sessions/not-a-uuid/revoke", { cookie })).status).toBe(200);
  });

  it("audits successful and failed logins", async () => {
    const rows = await auditRows("login");
    expect(rows.some((r) => r.outcome === "ok" && r.user_id === owner.id)).toBe(true);
    expect(rows.some((r) => r.outcome === "fail" && r.user_id === null && r.target === "nobody-here")).toBe(true);
    expect(rows.some((r) => r.outcome === "denied")).toBe(true);
  });
});
