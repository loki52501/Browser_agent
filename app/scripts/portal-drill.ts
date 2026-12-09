/**
 * Portal drill (staging only, `npm run staging` first): a member takes over their own browser
 * through /portal on the public port, and another member's portal token cannot drive it.
 *
 *   npm run portal:drill
 *
 * Member A runs "handoff drill <url>" (the staging fake model opens the page, then hands off);
 * A's link comes from the outbox. Member B gets a hand-off token on B's own task. Each token's
 * status, frame, click, type and resume are tried; frames land in .staging/portal-*.png.
 * It seeds two members into agent_app_staging and refuses any other database.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import pg from "pg";
import { hashPasscode } from "../src/auth/crypto";
import type { UserId } from "../src/model/accounts";
import { createPgStores } from "../src/model/store/pgStore";
import { ENV_PATH, parseEnvFile, STAGING_DIR } from "./staging/env";

const env = parseEnvFile(ENV_PATH);
const DB = env.DATABASE_URL ?? "";
if (new URL(DB).pathname !== "/agent_app_staging") throw new Error("staging only: DATABASE_URL must be agent_app_staging");
const PANEL = `http://127.0.0.1:${env.PANEL_PORT}`;
const PUBLIC = `http://127.0.0.1:${env.VAPI_PORT}`;
const SHOP = `http://127.0.0.1:${env.SHOP_PORT}`;
const OUT = STAGING_DIR;
const PASSWORD = "drill member pass 5521";
const run = randomBytes(3).toString("hex");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const admin = new pg.Pool({ connectionString: DB });
const stores = createPgStores({ connectionString: DB, appRole: false });
const log = (...a: unknown[]) => console.log(...a);

async function seed(name: string): Promise<{ id: UserId; username: string }> {
  const username = `drill-${name}-${run}`;
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO users (username, phone_e164, password_hash, role, status) VALUES ($1, $2, $3, 'member', 'active') RETURNING id`,
    [username, `+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`, await hashPasscode(PASSWORD)],
  );
  return { id: rows[0].id as UserId, username };
}

async function login(username: string): Promise<string> {
  const res = await fetch(`${PANEL}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: PANEL, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password: PASSWORD, next: "/" }).toString(),
  });
  const sid = res.headers.getSetCookie().find((c) => c.startsWith("__Host-sid="));
  if (!sid) throw new Error(`login ${username}: ${res.status}`);
  return sid.split(";")[0].slice("__Host-sid=".length);
}

async function task(cookie: string, goal: string): Promise<string> {
  const res = await fetch(`${PANEL}/api/task`, {
    method: "POST",
    headers: { origin: PANEL, cookie: `__Host-sid=${cookie}`, "content-type": "application/json" },
    body: JSON.stringify({ goal }),
  });
  const body = (await res.json()) as { taskId?: string };
  if (!body.taskId) throw new Error(`task: ${res.status} ${JSON.stringify(body)}`);
  return body.taskId;
}

async function waitFor<T>(what: string, fn: () => Promise<T | null>, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

const status = async (taskId: string) => (await admin.query(`SELECT status FROM tasks WHERE id = $1`, [taskId])).rows[0]?.status as string;

async function portal(method: "GET" | "POST", path: string, token: string, body?: unknown) {
  const res = await fetch(`${PUBLIC}/portal/${path}`, {
    method,
    headers: { "x-portal-token": token, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get("content-type") ?? "";
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    pageUrl: res.headers.get("x-page-url"),
    png: type.startsWith("image/png") ? buf : null,
    json: type.includes("json") ? JSON.parse(buf.toString("utf8")) : null,
  };
}

try {
  const a = await seed("a");
  const b = await seed("b");
  const [ca, cb] = [await login(a.username), await login(b.username)];
  log(`members ${a.username} ${b.username}`);

  // B: a quick task of B's own, so B has a task (and a harness) to hang a hand-off token on.
  const bTask = await task(cb, "what time is it");
  await waitFor("B's task to end", async () => (["done", "failed", "could_not", "unconfirmed", "cancelled"].includes(await status(bTask)) ? true : null));

  // A: the drill opens A's page in A's own Chromium, then hands off.
  const aMarker = `A-${run}`;
  const aTask = await task(ca, `handoff drill ${SHOP}/drill/sign-in?who=${aMarker}`);
  const row = await waitFor("A's hand-off link in the outbox", async () => {
    const { rows } = await admin.query(`SELECT channel, payload_json FROM outbox WHERE task_id = $1 AND kind = 'handoff_request'`, [aTask]);
    return rows[0] ?? null;
  });
  const portalUrl: string = row.payload_json.portalUrl;
  const aToken = new URL(portalUrl).pathname.split("/").pop()!;
  log(`A task ${await status(aTask)}; outbox ${row.channel} handoff_request; portal link base ${new URL(portalUrl).origin}`);

  // B: a hand-off token on B's own task, as B's link would carry.
  const bToken = randomBytes(32).toString("hex");
  await stores.forUser(b.id).handoffs.create({ taskId: bTask, reason: "B drill", url: `${SHOP}/`, tokenHash: sha256(bToken), expiresAt: new Date(Date.now() + 600_000) });

  const sA = await portal("GET", "status", aToken);
  log(`A GET  /portal/status      ${sA.status} url=${sA.json?.url}`);
  const fA = await portal("GET", "frame", aToken);
  log(`A GET  /portal/frame       ${fA.status} png=${fA.png ? `${fA.png.length} bytes, magic ${fA.png.subarray(1, 4).toString()}` : "none"} X-Page-Url=${fA.pageUrl}`);
  if (fA.png) fs.writeFileSync(`${OUT}/portal-a.png`, fA.png);
  log(`A POST /portal/click       ${(await portal("POST", "click", aToken, { x: 370, y: 100 })).status}`);
  log(`A POST /portal/type        ${(await portal("POST", "type", aToken, { text: "alice", submit: true })).status}`);
  await new Promise((r) => setTimeout(r, 1500));
  const fA2 = await portal("GET", "frame", aToken);
  log(`A GET  /portal/frame       ${fA2.status} X-Page-Url=${fA2.pageUrl}`);
  if (fA2.png) fs.writeFileSync(`${OUT}/portal-a-typed.png`, fA2.png);

  // B's token reaches B's browser only.
  const sB = await portal("GET", "status", bToken);
  log(`B GET  /portal/status      ${sB.status} handoff=${sB.json?.handoffId === sA.json?.handoffId ? "A's (LEAK)" : "B's own"} url=${sB.json?.url}`);
  const fB = await portal("GET", "frame", bToken);
  log(`B GET  /portal/frame       ${fB.status} X-Page-Url=${fB.pageUrl}`);
  if (fB.png) fs.writeFileSync(`${OUT}/portal-b.png`, fB.png);
  log(`B POST /portal/type        ${(await portal("POST", "type", bToken, { text: "mallory", submit: true })).status}`);
  log(`B POST /portal/click       ${(await portal("POST", "click", bToken, { x: 370, y: 100 })).status}`);
  await new Promise((r) => setTimeout(r, 1500));
  const fA3 = await portal("GET", "frame", aToken);
  log(`A after B typed: X-Page-Url=${fA3.pageUrl} (A's page has mallory: ${String(fA3.pageUrl).includes("mallory")})`);
  log(`B frame after:   X-Page-Url=${(await portal("GET", "frame", bToken)).pageUrl}`);
  log(`B POST /portal/resume      ${(await portal("POST", "resume", bToken)).status}; A still ${await status(aTask)}`);
  log(`random token /status       ${(await portal("GET", "status", randomBytes(32).toString("hex"))).status}`);

  const rA = await portal("POST", "resume", aToken);
  log(`A POST /portal/resume      ${rA.status} ${JSON.stringify(rA.json)}`);
  await waitFor("A's task to end", async () => (["done", "failed", "could_not", "unconfirmed", "cancelled"].includes(await status(aTask)) ? true : null));
  log(`A task now ${await status(aTask)}; A token after resume /status ${(await portal("GET", "status", aToken)).status}`);
} finally {
  await stores.close();
  await admin.end();
}
