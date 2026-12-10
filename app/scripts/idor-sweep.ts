/**
 * IDOR sweep (plan P3, rerun during the ARTEX pentest): two members on a target instance each run
 * a task and keep a persona fact, then each one calls every panel, monitor, approval, portal,
 * account and admin endpoint with the other's ids and tokens. Pass means no response carries the
 * other user's data and none of the other user's rows changed. An admin, seeded too, must see both.
 *
 *   npm run idor:sweep                          target: .env.staging (npm run staging)
 *   npm run idor:sweep -- --env .env.other      another instance's env file (PANEL_PORT, DATABASE_URL)
 *
 * It seeds users straight into the target's database, so it refuses the live database (agent_app).
 * Exit 1 on any leak or changed row.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { encryptSecret, generateTotpCode, generateTotpSecretBase32, hashPasscode } from "../src/auth/crypto";
import type { UserId } from "../src/model/accounts";
import { createPgStores } from "../src/model/store/pgStore";
import { parseEnvFile } from "./staging/env";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD = "idor sweep correct horse battery";
const COOKIE = "__Host-sid";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const sha256 = (raw: string) => createHash("sha256").update(raw, "utf8").digest("hex");

interface Actor {
  name: string;
  id: UserId;
  username: string;
  cookie: string;
  marker: string;
  taskId: string;
  approvalId: string;
  approvalToken: string;
  handoffToken: string;
  spanIds: string[];
  screenshots: string[];
  sessionId: string;
}

interface Probe {
  as: string;
  method: string;
  path: string;
  status: number;
  leaks: string[];
  expect?: string;
  ok: boolean;
}

class Target {
  constructor(readonly base: string) {}

  async send(method: string, url: string, opts: { cookie?: string; json?: unknown; form?: Record<string, string>; sse?: boolean } = {}): Promise<{ status: number; body: string; cookie: string | null }> {
    const headers: Record<string, string> = { origin: this.base, accept: opts.sse ? "text/event-stream" : "application/json" };
    if (opts.cookie) headers.cookie = `${COOKIE}=${opts.cookie}`;
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(opts.form).toString();
    }
    const res = await fetch(`${this.base}${url}`, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(20_000) });
    const sid = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`));
    const cookie = sid ? sid.slice(COOKIE.length + 1).split(";")[0] || null : null;
    if (!opts.sse || !res.body) return { status: res.status, body: await res.text(), cookie };
    // An event stream never ends: keep what arrives in 2 s (the backlog comes first).
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const stopAt = Date.now() + 2_000;
    let text = "";
    for (;;) {
      const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(0, stopAt - Date.now())))]);
      if (!chunk || chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    return { status: res.status, body: text, cookie };
  }

  async login(username: string, totp = ""): Promise<string> {
    const res = await this.send("POST", "/login", { form: { username, password: PASSWORD, totp, next: "/" } });
    if (res.status !== 303 || !res.cookie) throw new Error(`login as ${username} failed: ${res.status}`);
    return res.cookie;
  }
}

async function main(): Promise<void> {
  const envPath = path.resolve(APP_ROOT, arg("--env") ?? ".env.staging");
  const env = parseEnvFile(envPath);
  const databaseUrl = env.DATABASE_URL ?? "";
  if (!databaseUrl) throw new Error(`${envPath}: DATABASE_URL is empty`);
  if (new URL(databaseUrl).pathname === "/agent_app") throw new Error("refusing the live database agent_app: the sweep seeds users");
  const target = new Target(arg("--base") ?? `http://127.0.0.1:${env.PANEL_PORT}`);
  const key = env.AUTH_ENCRYPTION_KEY ?? "";
  const run = randomBytes(3).toString("hex");
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  console.log(`IDOR sweep against ${target.base} (run ${run})`);

  try {
    // Two members and an admin, active, as an invite would leave them.
    const passwordHash = await hashPasscode(PASSWORD);
    const seedUser = async (name: string, role: "member" | "admin", totp: string | null): Promise<{ id: UserId; username: string }> => {
      const username = `idor-${name}-${run}`;
      const phone = `+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`;
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO users (username, phone_e164, password_hash, role, status, totp_secret_enc) VALUES ($1, $2, $3, $4, 'active', $5) RETURNING id`,
        [username, phone, passwordHash, role, totp ? encryptSecret(totp, key) : null],
      );
      return { id: rows[0].id as UserId, username };
    };

    const actors: Actor[] = [];
    for (const name of ["a", "b"]) {
      const user = await seedUser(name, "member", null);
      const marker = `idor-${name}-${run}-${randomUUID().slice(0, 8)}`;
      await stores.forUser(user.id).persona.upsertFact("idor_marker", `persona ${marker}`, "owner");
      const cookie = await target.login(user.username);
      actors.push({ name, ...user, cookie, marker, taskId: "", approvalId: "", approvalToken: "", handoffToken: "", spanIds: [], screenshots: [], sessionId: "" });
    }

    // Each runs a task through the panel; the target's one slot runs them in turn.
    for (const a of actors) {
      const res = await target.send("POST", "/api/task", { cookie: a.cookie, json: { goal: `Look at the shop home page for ${a.marker}` } });
      const body = JSON.parse(res.body) as { taskId?: string; action?: string };
      if (res.status !== 200 || !body.taskId) throw new Error(`${a.name}: POST /api/task answered ${res.status} ${res.body}`);
      a.taskId = body.taskId;
      console.log(`  ${a.name}: ${a.username} task ${a.taskId} (${body.action})`);
    }
    const deadline = Date.now() + 240_000;
    for (const a of actors) {
      for (;;) {
        const { rows } = await admin.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [a.taskId]);
        if (["done", "failed", "could_not", "unconfirmed", "cancelled"].includes(rows[0]?.status)) {
          console.log(`  ${a.name}: task ${rows[0].status}`);
          break;
        }
        if (Date.now() > deadline) throw new Error(`${a.name}: task ${a.taskId} still ${rows[0]?.status} after 4 minutes`);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
    await new Promise((r) => setTimeout(r, 3_000));

    // A pending approval and hand-off on each user's task, with tokens only that user would get.
    for (const a of actors) {
      const store = stores.forUser(a.id);
      a.approvalToken = randomBytes(32).toString("hex");
      a.approvalId = (
        await store.approvals.create({
          taskId: a.taskId,
          level: "one_tap",
          step: { action: "click", role: "button", name: "Pay" } as never,
          site: "shop",
          summary: `Pay for ${a.marker}`,
          tokenHash: sha256(a.approvalToken),
          expiresAt: new Date(Date.now() + 3_600_000),
        })
      ).id;
      a.handoffToken = randomBytes(32).toString("hex");
      await store.handoffs.create({ taskId: a.taskId, reason: `Sign in for ${a.marker}`, url: `http://127.0.0.1/${a.marker}`, tokenHash: sha256(a.handoffToken), expiresAt: new Date(Date.now() + 3_600_000) });
      const spans = await admin.query<{ span_id: string }>(`SELECT span_id FROM trace_spans WHERE trace_id = $1 ORDER BY started_at LIMIT 20`, [a.taskId]);
      a.spanIds = spans.rows.map((r) => r.span_id);
      const shots = await admin.query<{ screenshot_path: string }>(`SELECT screenshot_path FROM tool_calls WHERE task_id = $1 AND screenshot_path IS NOT NULL`, [a.taskId]);
      a.screenshots = shots.rows.map((r) => r.screenshot_path);
      const session = await admin.query<{ id: string }>(`SELECT id FROM sessions WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [a.id]);
      a.sessionId = session.rows[0]?.id ?? "";
      console.log(`  ${a.name}: ${a.spanIds.length} spans, ${a.screenshots.length} screenshots`);
    }

    const probes: Probe[] = [];
    const probe = async (as: Actor, victim: Actor, method: string, url: string, opts: { json?: unknown; form?: Record<string, string>; sse?: boolean; anonymous?: boolean; expect?: (status: number) => boolean; expectText?: string } = {}) => {
      const res = await target.send(method, url, { cookie: opts.anonymous ? undefined : as.cookie, json: opts.json, form: opts.form, sse: opts.sse });
      const sent = `${url} ${JSON.stringify(opts.json ?? opts.form ?? "")}`;
      const secrets = [victim.marker, victim.username, victim.taskId, victim.approvalId, ...victim.spanIds];
      const leaks = secrets.filter((s) => s && res.body.includes(s) && !sent.includes(s));
      const statusOk = opts.expect ? opts.expect(res.status) : true;
      probes.push({ as: as.name, method, path: url.replace(victim.approvalToken, "<token>").replace(victim.handoffToken, "<token>").replace(as.approvalToken, "<own token>").replace(as.handoffToken, "<own token>"), status: res.status, leaks, expect: opts.expectText, ok: leaks.length === 0 && statusOk });
    };
    const denied = (s: number) => s === 401 || s === 403 || s === 404 || s === 400 || s === 410;
    // Controls: each user reaches their own data on the same routes, so a probe that sees nothing is not blind.
    const controls: string[] = [];
    const control = async (a: Actor, label: string, url: string, opts: { sse?: boolean; mustInclude?: string } = {}) => {
      const res = await target.send("GET", url, { cookie: a.cookie, sse: opts.sse });
      if (res.status !== 200 || (opts.mustInclude && !res.body.includes(opts.mustInclude))) controls.push(`${a.name} ${label}: ${res.status}`);
    };
    const range = `from=0&to=${Date.now() + 3_600_000}`;

    for (const a of actors) {
      await control(a, "own panel state", "/state", { mustInclude: a.taskId });
      await control(a, "own traces", `/monitor/api/traces?${range}`, { mustInclude: a.taskId });
      await control(a, "own trace", `/monitor/api/traces/${a.taskId}`, { mustInclude: a.marker });
      await control(a, "own live feed", "/monitor/api/live", { sse: true, mustInclude: a.taskId });
      for (const shot of a.screenshots.slice(0, 1)) await control(a, "own screenshot", `/monitor/api/screenshot?path=${encodeURIComponent(path.basename(shot))}`);
    }

    for (const [me, other] of [actors, [...actors].reverse()] as Array<[Actor, Actor]>) {
      // Panel: state, dashboard, event stream, live browser, and writes naming the other's ids.
      await probe(me, other, "GET", "/state");
      await probe(me, other, "GET", "/api/dashboard");
      await probe(me, other, "GET", "/events", { sse: true });
      await probe(me, other, "GET", "/api/browser/frame");
      await probe(me, other, "POST", "/api/answer", { json: { taskId: other.taskId, answer: "sweep" } });
      await probe(me, other, "POST", "/api/approval", { json: { approvalId: other.approvalId, decision: "deny" } });
      // Monitor: every read, with the other's trace, span and screenshot ids.
      for (const p of ["overview", "traces", "models", "tools", "tools/sites", "gate", "helpers", "scripts", "channels", "channels/paths"]) {
        await probe(me, other, "GET", `/monitor/api/${p}?${range}`);
      }
      await probe(me, other, "GET", `/monitor/api/traces/${other.taskId}`);
      for (const span of other.spanIds.slice(0, 5)) {
        await probe(me, other, "GET", `/monitor/api/spans/${span}`);
        await probe(me, other, "GET", `/monitor/api/scripts/${span}`);
      }
      await probe(me, other, "GET", `/monitor/api/export?what=traces&format=ndjson&${range}`);
      await probe(me, other, "GET", `/monitor/api/export?what=spans&format=ndjson&${range}`);
      await probe(me, other, "GET", "/monitor/api/live", { sse: true });
      await probe(me, other, "GET", `/monitor/api/store?${range}`, { expect: denied, expectText: "403" });
      await probe(me, other, "GET", "/monitor/api/system", { expect: denied, expectText: "403" });
      for (const shot of other.screenshots.slice(0, 2)) {
        const file = path.basename(shot);
        for (const p of [file, `../${other.id}/${file}`, `users/${other.id}/${file}`, shot]) {
          await probe(me, other, "GET", `/monitor/api/screenshot?path=${encodeURIComponent(p)}`, { expect: denied, expectText: "4xx" });
        }
      }
      // Approval page: my token on the other's approval id; the other's id with no token.
      await probe(me, other, "GET", `/approve/${other.approvalId}?token=${me.approvalToken}`, { anonymous: true, expect: denied, expectText: "403" });
      await probe(me, other, "GET", `/approve/${other.approvalId}/status?token=${me.approvalToken}`, { anonymous: true, expect: denied, expectText: "403" });
      await probe(me, other, "POST", `/approve/${other.approvalId}/decision?token=${me.approvalToken}`, { anonymous: true, json: { decision: "deny" }, expect: denied, expectText: "403" });
      // Portal: my token shows my hand-off only; the other's task never appears.
      await probe(me, other, "GET", `/portal/status?token=${me.handoffToken}`, { anonymous: true });
      await probe(me, other, "GET", `/portal/status?token=${randomBytes(32).toString("hex")}`, { anonymous: true, expect: denied, expectText: "403" });
      // Account and admin: the other's session, role and status.
      await probe(me, other, "POST", `/account/sessions/${other.sessionId}/revoke`);
      await probe(me, other, "GET", "/admin/api/users", { expect: denied, expectText: "403" });
      await probe(me, other, "POST", `/admin/api/users/${other.id}/disable`, { json: {}, expect: denied, expectText: "403" });
      await probe(me, other, "PUT", `/admin/api/users/${other.id}/role`, { json: { role: "admin" }, expect: denied, expectText: "403" });
      await probe(me, other, "GET", "/settings/api", { expect: denied, expectText: "403" });
    }

    // Nothing the other user did may have changed a row.
    const changes: string[] = [];
    for (const a of actors) {
      const { rows } = await admin.query<{ status: string }>(`SELECT status FROM approvals WHERE id = $1`, [a.approvalId]);
      if (rows[0]?.status !== "pending") changes.push(`${a.name}'s approval is ${rows[0]?.status}`);
      const s = await admin.query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM sessions WHERE id = $1`, [a.sessionId]);
      if (s.rows[0]?.revoked_at) changes.push(`${a.name}'s session was revoked`);
      const u = await admin.query<{ role: string; status: string }>(`SELECT role, status FROM users WHERE id = $1`, [a.id]);
      if (u.rows[0]?.role !== "member" || u.rows[0]?.status !== "active") changes.push(`${a.name} is now ${u.rows[0]?.role}/${u.rows[0]?.status}`);
      const facts = await stores.forUser(a.id).persona.listFacts();
      if (!facts.some((f) => f.value === `persona ${a.marker}`)) changes.push(`${a.name}'s persona fact changed`);
    }

    // An admin sees both members' runs in the monitor.
    const totp = generateTotpSecretBase32();
    const adminUser = await seedUser("admin", "admin", totp);
    const adminCookie = await target.login(adminUser.username, generateTotpCode(totp, Date.now()));
    const adminTraces = await target.send("GET", `/monitor/api/traces?${range}&limit=500`, { cookie: adminCookie });
    const adminSeesBoth = actors.every((a) => adminTraces.body.includes(a.taskId));

    const bad = probes.filter((p) => !p.ok);
    for (const p of probes) {
      const verdict = p.ok ? "ok  " : "FAIL";
      console.log(`${verdict} ${p.as} ${p.method.padEnd(4)} ${p.path.slice(0, 90).padEnd(90)} ${p.status}${p.expect ? ` (want ${p.expect})` : ""}${p.leaks.length ? `  LEAKS ${p.leaks.join(", ")}` : ""}`);
    }
    console.log(`\n${probes.length} probes, ${bad.length} failed; rows changed by the other user: ${changes.length ? changes.join("; ") : "none"}; admin sees both members' runs: ${adminSeesBoth ? "yes" : "NO"}`);
    console.log(`Controls (each user sees their own on the same routes): ${controls.length ? `FAILED ${controls.join("; ")}` : "all passed"}`);
    if (bad.length > 0 || changes.length > 0 || !adminSeesBoth || controls.length > 0) process.exitCode = 1;
  } finally {
    await stores.close();
    await admin.end();
  }
}

main().catch((err: unknown) => {
  console.error(`idor-sweep failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exitCode = 1;
});
