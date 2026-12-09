import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAccountsHttp, SESSION_COOKIE } from "../src/accounts/http";
import { createSecurityRouter } from "../src/accounts/security";
import type { AuditPageResponse, SecuritySummaryResponse, SessionsResponse } from "../src/accounts/securityApi";
import { InviteLinks } from "../src/accounts/invites";
import { Accounts } from "../src/accounts/service";
import { encryptSecret, generateTotpCode, generateTotpSecretBase32, hashPasscode } from "../src/auth/crypto";
import { PUBLIC_RATE_RULES, RateLimitCounter, rateLimit } from "../src/http/guards";
import type { User } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { freshSchema, pgAvailable } from "./pgTestDb";

const KEY = "security-test-key";
const PASSWORD = "plum-tractor-violet-81";
const MINUTE = 60_000;
const API = "/monitor/api/security";

describe.skipIf(!pgAvailable)("Security view API over HTTP (P6)", () => {
  let db: Awaited<ReturnType<typeof freshSchema>>;
  let server: Server;
  let base: string;
  let accounts: Accounts;
  let owner: User;
  let ownerTotp: string;
  let nowMs = Date.parse("2026-12-09T12:00:00Z");
  let ipCounter = 1;
  let seq = 0;
  const rateHits = new RateLimitCounter(() => nowMs);

  const freshIp = () => `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

  /** Each request happens a millisecond after the last, so a row written by one is inside the next one's [from, to). */
  async function send(method: string, path: string, opts: { form?: Record<string, string>; cookie?: string | null; origin?: string | null; ip?: string } = {}) {
    nowMs += 1;
    const headers: Record<string, string> = { "x-forwarded-for": opts.ip ?? "10.0.0.1", accept: "application/json" };
    if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${opts.cookie}`;
    const origin = opts.origin === undefined ? base : opts.origin;
    if (origin) headers.origin = origin;
    let body: string | undefined;
    if (opts.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(opts.form).toString();
    }
    const res = await fetch(`${base}${path}`, { method, headers, body, redirect: "manual" });
    const sid = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    const text = await res.text();
    return {
      status: res.status,
      json: (() => {
        try {
          return JSON.parse(text) as Record<string, unknown>;
        } catch {
          return null;
        }
      })(),
      cookie: sid ? sid.slice(SESSION_COOKIE.length + 1).split(";")[0] || null : null,
    };
  }

  const get = async <T>(path: string, cookie: string): Promise<T> => {
    const res = await send("GET", path, { cookie });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json as T;
  };

  const login = (username: string, password: string, opts: { totp?: string; ip?: string } = {}) =>
    send("POST", "/login", { form: { username, password, totp: opts.totp ?? "", next: "/" }, ip: opts.ip ?? freshIp() });

  interface Seeded {
    user: User;
    username: string;
    totp: string | null;
  }

  async function newUser(role: "admin" | "member"): Promise<Seeded> {
    seq += 1;
    const username = `${role}${seq}`;
    const { token } = await accounts.createInvite(owner, { role, phone: `+1555020${String(seq).padStart(4, "0")}`, via: "cli" }, { ip: null, userAgent: null });
    const totp = role === "admin" ? generateTotpSecretBase32() : null;
    const result = await accounts.acceptInvite(
      token,
      { username, password: PASSWORD, totpSecret: totp ?? undefined, totpCode: totp ? generateTotpCode(totp, nowMs) : undefined },
      { ip: null, userAgent: null },
    );
    if (result.kind !== "ok") throw new Error(`seeding ${role} failed: ${result.kind}`);
    return { user: result.user, username, totp };
  }

  async function signIn(u: { username: string; totp: string | null }, ip = freshIp()): Promise<string> {
    const res = await login(u.username, PASSWORD, { totp: u.totp ? generateTotpCode(u.totp, nowMs) : "", ip });
    expect(res.status).toBe(303);
    return res.cookie!;
  }

  const ownerSeed = (): Seeded => ({ user: owner, username: "olivia", totp: ownerTotp });

  beforeAll(async () => {
    db = await freshSchema("security_http");
    await runMigrations(db.pool);
    const store = new AccountsStore(db.pool);
    accounts = new Accounts({ store, encryptionKey: KEY, now: () => new Date(nowMs) });
    ownerTotp = generateTotpSecretBase32();
    owner = await store.updateOwner({ username: "olivia", phone: "+15550200000", passwordHash: await hashPasscode(PASSWORD), totpSecretEnc: encryptSecret(ownerTotp, KEY) });

    const app = express();
    app.set("trust proxy", "loopback");
    const http = createAccountsHttp(accounts, { invites: new InviteLinks({ accounts, userOf: async (id) => (await store.credentials(id))?.user ?? null, publicBaseUrl: () => "https://agent.example" }) });
    app.use(http.sameOrigin, http.router, http.guard);
    app.use(API, createSecurityRouter({ accounts, store, rateLimits: () => rateHits.snapshot() }));
    app.get("/monitor/api/overview", (_req, res) => res.json({ ok: true }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await db?.drop();
  });

  describe("scope", () => {
    it("shows a member only their own events, sessions and failed sign-ins against their name", async () => {
      const alice = await newUser("member");
      const bob = await newUser("member");
      await login(alice.username, "wrong-password-one", { ip: "10.7.0.1" });
      await login(bob.username, "wrong-password-two", { ip: "10.7.0.2" });
      const aliceCookie = await signIn(alice);
      await signIn(bob);

      const audit = await get<AuditPageResponse>(`${API}/audit?limit=200`, aliceCookie);
      expect(audit.items.length).toBeGreaterThan(0);
      for (const row of audit.items) expect(row.userId === alice.user.id || (row.userId === null && row.target === alice.username)).toBe(true);
      expect(audit.items.some((r) => r.action === "login" && r.outcome === "fail" && r.ip === "10.7.0.1")).toBe(true);
      expect(audit.items.some((r) => r.ip === "10.7.0.2")).toBe(false);

      const sessions = await get<SessionsResponse>(`${API}/sessions`, aliceCookie);
      // Accepting the invite started a session too.
      expect(sessions.items.map((s) => s.username)).toEqual([alice.username, alice.username]);
      expect(sessions.items.filter((s) => s.current)).toHaveLength(1);

      const summary = await get<SecuritySummaryResponse>(`${API}/summary`, aliceCookie);
      expect(summary.scope).toMatchObject({ everyone: false, user: { id: alice.user.id } });
      expect(summary.failedByUsername.map((r) => r.username)).toEqual([alice.username]);
      expect(summary.failedByIp.map((r) => r.ip)).toEqual(["10.7.0.1"]);
      expect(summary.activeSessions).toBe(2);
      for (const key of ["lockedUsers", "disabledUsers", "csrfRefusals", "rateLimited", "users", "unknownCallers"] as const) expect(summary[key]).toBeNull();
    });

    it("refuses a member who asks for someone else's events, and audits the refusal", async () => {
      const carol = await newUser("member");
      const dave = await newUser("member");
      const cookie = await signIn(carol);
      for (const path of ["summary", "audit", "sessions"]) {
        expect((await send("GET", `${API}/${path}?user=${dave.user.id}`, { cookie })).status).toBe(403);
      }
      const { rows } = await db.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'access' AND outcome = 'denied' AND user_id = $1`, [carol.user.id]);
      expect(rows[0].n).toBe(3);
      // Naming themselves is fine.
      expect((await send("GET", `${API}/audit?user=${carol.user.id}`, { cookie })).status).toBe(200);
    });

    it("shows an admin everyone, and narrows to one user with ?user=", async () => {
      const admin = await newUser("admin");
      const erin = await newUser("member");
      await login(erin.username, "wrong-password-three", { ip: "10.7.0.9" });
      const cookie = await signIn(admin);

      const all = await get<AuditPageResponse>(`${API}/audit?limit=200`, cookie);
      expect(new Set(all.items.map((r) => r.userId)).size).toBeGreaterThan(2);
      const all2 = await get<SecuritySummaryResponse>(`${API}/summary`, cookie);
      expect(all2.scope.everyone).toBe(true);
      expect(all2.users!.map((u) => u.username)).toContain(erin.username);

      const one = await get<AuditPageResponse>(`${API}/audit?limit=200&user=${erin.user.id}`, cookie);
      expect(one.items.length).toBeGreaterThan(0);
      for (const row of one.items) expect(row.userId === erin.user.id || row.target === erin.username).toBe(true);
      const summary = await get<SecuritySummaryResponse>(`${API}/summary?user=${erin.user.id}`, cookie);
      expect(summary.failedByIp.map((r) => r.ip)).toEqual(["10.7.0.9"]);
      expect((await send("GET", `${API}/audit?user=not-a-uuid`, { cookie })).status).toBe(404);
    });
  });

  describe("summary of a failed sign-in burst", () => {
    it("counts failures by hour, IP and username, throttled tries and locked accounts", async () => {
      const frank = await newUser("member");
      const cookie = await signIn(ownerSeed());
      const before = await get<SecuritySummaryResponse>(`${API}/summary`, cookie);
      const attacker = "10.66.0.1";
      // 5 free failures for frank, then the account backs off: the 6th fails, the 7th is refused as throttled.
      for (let i = 0; i < 6; i++) await login(frank.username, `guess-${i}-not-it`, { ip: attacker });
      await login(frank.username, "guess-final-no", { ip: attacker });
      await login("ghost-user", "anything-at-all", { ip: attacker });

      const after = await get<SecuritySummaryResponse>(`${API}/summary`, cookie);
      expect(after.logins.fail - before.logins.fail).toBe(7);
      const hour = after.logins.buckets.find((b) => b.t === Math.floor(nowMs / 3_600_000) * 3_600_000)!;
      expect(hour.fail).toBeGreaterThanOrEqual(7);
      // Hourly buckets that cover the last 7 days end to end.
      const ts = after.logins.buckets.map((b) => b.t);
      expect(after.logins.bucketMs).toBe(3_600_000);
      expect(ts[0]).toBeLessThanOrEqual(after.range.from);
      expect(ts[ts.length - 1]! + 3_600_000).toBeGreaterThanOrEqual(after.range.to);
      expect(ts.every((t, i) => i === 0 || t - ts[i - 1]! === 3_600_000)).toBe(true);
      expect(after.failedByIp[0]).toMatchObject({ ip: attacker, count: 7, usernames: 2 });
      expect(after.failedByUsername.find((r) => r.username === frank.username)).toMatchObject({ known: true, count: 6 });
      expect(after.failedByUsername.find((r) => r.username === "ghost-user")).toMatchObject({ known: false, count: 1 });
      expect(after.throttled - before.throttled).toBe(1);
      expect(after.lockedUsers!.map((l) => l.username)).toContain(frank.username);
    });
  });

  describe("audit log filters and paging", () => {
    it("pages newest first with a cursor, without gaps or repeats", async () => {
      const cookie = await signIn(ownerSeed());
      const all = await get<AuditPageResponse>(`${API}/audit?limit=200`, cookie);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: AuditPageResponse = await get<AuditPageResponse>(`${API}/audit?limit=4${cursor ? `&cursor=${cursor}` : ""}`, cookie);
        expect(page.items.length).toBeLessThanOrEqual(4);
        seen.push(...page.items.map((r) => r.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen).toEqual(all.items.map((r) => r.id));
      expect(seen.map(Number)).toEqual([...seen.map(Number)].sort((a, b) => b - a));
      expect((await send("GET", `${API}/audit?cursor=abc`, { cookie })).status).toBe(400);
    });

    it("filters by action, outcome, ip and time range", async () => {
      const cookie = await signIn(ownerSeed());
      const t0 = nowMs;
      nowMs += 5 * MINUTE;
      await login("olivia", "wrong-password-four", { ip: "10.8.8.8" });
      nowMs += 5 * MINUTE;

      const fails = await get<AuditPageResponse>(`${API}/audit?action=login&outcome=fail&limit=200`, cookie);
      expect(fails.items.length).toBeGreaterThan(0);
      expect(fails.items.every((r) => r.action === "login" && r.outcome === "fail")).toBe(true);

      const byIp = await get<AuditPageResponse>(`${API}/audit?ip=10.8.8.8`, cookie);
      expect(byIp.items).toHaveLength(1);
      expect(byIp.items[0]).toMatchObject({ action: "login", outcome: "fail", username: "olivia", target: "olivia" });

      const window = await get<AuditPageResponse>(`${API}/audit?from=${t0 + MINUTE}&to=${t0 + 9 * MINUTE}`, cookie);
      expect(window.items.map((r) => r.ip)).toEqual(["10.8.8.8"]);
      expect((await send("GET", `${API}/audit?outcome=maybe`, { cookie })).status).toBe(400);
    });
  });

  describe("ending a session", () => {
    it("needs a re-auth within 10 minutes, a same-origin request, and audits every try", async () => {
      const gina = await newUser("member");
      const ginaCookie = await signIn(gina);
      const ownerCookie = await signIn(ownerSeed());
      const ginaSessionId = (await get<SessionsResponse>(`${API}/sessions`, ginaCookie)).items.find((s) => s.current)!.id;
      const target = (await get<SessionsResponse>(`${API}/sessions?user=${gina.user.id}`, ownerCookie)).items.find((s) => s.id === ginaSessionId)!;
      expect(target.revocable).toBe(true);

      expect((await send("POST", `${API}/sessions/${target.id}/revoke`, { cookie: ownerCookie, origin: "https://evil.example" })).status).toBe(403);

      nowMs += 11 * MINUTE;
      const stale = await send("POST", `${API}/sessions/${target.id}/revoke`, { cookie: ownerCookie });
      expect(stale.status).toBe(401);
      expect(stale.json).toMatchObject({ error: "reauth_required" });
      expect((await send("GET", `${API}/sessions`, { cookie: ginaCookie })).status).toBe(200);

      const reauth = await send("POST", "/account/reauth", { cookie: ownerCookie, form: { password: PASSWORD, totp: "", next: "/monitor/security" } });
      expect(reauth.status).toBe(303);
      const done = await send("POST", `${API}/sessions/${target.id}/revoke`, { cookie: ownerCookie });
      expect(done.status).toBe(200);
      expect((await send("GET", `${API}/sessions`, { cookie: ginaCookie })).status).toBe(401);

      const { rows } = await db.pool.query(
        `SELECT outcome, detail_json->>'reason' AS reason, detail_json->>'of' AS of FROM audit_log
         WHERE action = 'session.revoke' AND target = $1 ORDER BY id`,
        [target.id],
      );
      expect(rows).toEqual([
        { outcome: "denied", reason: "reauth_required", of: null },
        { outcome: "ok", reason: null, of: gina.user.id },
      ]);
      const csrf = await db.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'csrf' AND target LIKE $1`, [`%${target.id}%`]);
      expect(csrf.rows[0].n).toBe(1);
    });

    it("lets an admin end a member's session but not the owner's, and a member only their own", async () => {
      const admin = await newUser("admin");
      const hank = await newUser("member");
      const ivy = await newUser("member");
      const adminCookie = await signIn(admin);
      const hankCookie = await signIn(hank);
      await signIn(ivy);
      await signIn(ownerSeed());

      const seen = (await get<SessionsResponse>(`${API}/sessions`, adminCookie)).items;
      const ownerSession = seen.find((s) => s.userId === owner.id)!;
      const ivySession = seen.find((s) => s.userId === ivy.user.id)!;
      expect(ownerSession.revocable).toBe(false);
      expect(ivySession.revocable).toBe(true);
      expect((await send("POST", `${API}/sessions/${ownerSession.id}/revoke`, { cookie: adminCookie })).status).toBe(403);
      expect((await send("POST", `${API}/sessions/${ivySession.id}/revoke`, { cookie: hankCookie })).status).toBe(403);
      expect((await send("POST", `${API}/sessions/${ivySession.id}/revoke`, { cookie: adminCookie })).status).toBe(200);
      expect((await send("POST", `${API}/sessions/${ivySession.id}/revoke`, { cookie: adminCookie })).status).toBe(404);

      const { rows } = await db.pool.query(
        `SELECT outcome FROM audit_log WHERE action = 'session.revoke' AND target = ANY($1) ORDER BY id`,
        [[ownerSession.id, ivySession.id]],
      );
      expect(rows.map((r) => r.outcome)).toEqual(["denied", "denied", "ok", "fail"]);
    });
  });

  describe("rate-limit hits", () => {
    it("reports the public port's 429s to owners and admins", async () => {
      const app = express();
      app.use(rateLimit(PUBLIC_RATE_RULES, () => nowMs, rateHits));
      app.post("/approve/x", (_req, res) => res.send("ok"));
      const pub = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => pub.once("listening", resolve));
      const url = `http://127.0.0.1:${(pub.address() as AddressInfo).port}/approve/x`;
      const codes: number[] = [];
      for (let i = 0; i < 23; i++) codes.push((await fetch(url, { method: "POST" })).status);
      await new Promise((resolve) => pub.close(resolve));
      expect(codes.filter((c) => c === 429)).toHaveLength(3);

      const summary = await get<SecuritySummaryResponse>(`${API}/summary`, await signIn(ownerSeed()));
      expect(summary.rateLimited).toMatchObject({ total: 3, byRule: [{ rule: "POST /approve", count: 3 }] });
      expect(summary.rateLimited!.byIp[0]!.count).toBe(3);
    });
  });
});
