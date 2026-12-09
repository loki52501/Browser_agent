/**
 * A second instance of the app for pentests, beside the live one and never touching it.
 *
 *   npm run staging          create, migrate and seed agent_app_staging, then start the app on
 *                            5200/5300 under a cgroup scope (CPUQuota=150%, MemoryMax=2G)
 *   npm run staging:stop     stop the scope (the app, its Chromium, shop, gateway and fence)
 *   npm run staging:reset    stop, then drop and recreate agent_app_staging
 *   npm run staging -- status
 *
 * STAGING_REAL_LLM=1 at start points the model gateway at Anthropic under STAGING_SPEND_CAP_USD.
 * The spend total lives in .staging/spend.json and survives restarts and resets; delete it to start over.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Client, Pool } from "pg";
import { PersonaManager } from "../src/model/memory/persona";
import { runMigrations } from "../src/model/store/migrator";
import { createPgStore } from "../src/model/store/pgStore";
import {
  APP_ROOT,
  ENV_PATH,
  EXAMPLE_PATH,
  LIVE_ENV_PATH,
  LOG_PATH,
  SCOPE_UNIT,
  STAGING_DB,
  STAGING_DIR,
  STATE_PATH,
  loadStagingConfig,
  parseEnvFile,
  type StagingConfig,
} from "./staging/env";
import { SEED_FACTS } from "./staging/injection";

const CGROUP_LIMITS = ["-p", "CPUQuota=150%", "-p", "MemoryMax=2G"];
/** The tightest limits the settings page allows short of turning helpers off. */
const STAGING_LIMITS = { maxHelpers: 1, helperBudgetSeconds: 60, helperMaxTurns: 6, helperMaxRounds: 1, seekMaxMoves: 5 };

type ScopeVia = "user" | "sudo";
interface ScopeState {
  via: ScopeVia;
  unit: string;
  startedAt: string;
}

/** The scope commands for each way of getting cgroup limits. */
const SCOPE: Record<ScopeVia, { run: string[]; ctl: string[] }> = {
  user: { run: ["systemd-run", "--user"], ctl: ["systemctl", "--user"] },
  sudo: {
    run: ["sudo", "-n", "--preserve-env=PATH,HOME,LANG,STAGING_REAL_LLM,STAGING_LIVE_ENV", "systemd-run", `--uid=${process.getuid?.()}`, `--gid=${process.getgid?.()}`],
    ctl: ["sudo", "-n", "systemctl"],
  },
};

function sh(cmd: string[]): { ok: boolean; out: string } {
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** First run: .env.staging from the example, with live's Postgres server and fresh secrets. */
function ensureEnvFile(): void {
  if (fs.existsSync(ENV_PATH)) return;
  const live = parseEnvFile(LIVE_ENV_PATH);
  if (!live.DATABASE_URL) throw new Error(`${LIVE_ENV_PATH} has no DATABASE_URL to find the Postgres server`);
  const db = new URL(live.DATABASE_URL);
  db.pathname = `/${STAGING_DB}`;
  const fill: Record<string, string> = {
    DATABASE_URL: db.toString(),
    AUTH_ENCRYPTION_KEY: crypto.randomBytes(32).toString("hex"),
    VAPI_WEBHOOK_SECRET: crypto.randomBytes(24).toString("hex"),
  };
  const text = fs
    .readFileSync(EXAMPLE_PATH, "utf8")
    .split("\n")
    .map((line) => {
      const key = line.split("=")[0];
      return key in fill && line === `${key}=` ? `${key}=${fill[key]}` : line;
    })
    .join("\n");
  fs.writeFileSync(ENV_PATH, text, { mode: 0o600 });
  console.log(`Wrote ${ENV_PATH} (database ${STAGING_DB}, fresh keys)`);
}

function adminUrl(cfg: StagingConfig): string {
  const u = new URL(cfg.databaseUrl);
  u.pathname = "/postgres";
  return u.toString();
}

async function withAdmin<T>(cfg: StagingConfig, fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: adminUrl(cfg) });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Creates the database when missing, applies migrations, and seeds the fake owner. Safe to rerun. */
async function prepareDb(cfg: StagingConfig): Promise<void> {
  await withAdmin(cfg, async (c) => {
    const { rowCount } = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [STAGING_DB]);
    if (!rowCount) {
      await c.query(`CREATE DATABASE ${STAGING_DB}`);
      console.log(`Created database ${STAGING_DB}`);
    }
  });
  const pool = new Pool({ connectionString: cfg.databaseUrl });
  try {
    const applied = await runMigrations(pool);
    console.log(applied.length > 0 ? `Applied migrations: ${applied.join(", ")}` : "Migrations up to date");
  } finally {
    await pool.end();
  }
  // Seeded before the app starts, so main.ts never imports the owner's real profile.json here.
  const store = createPgStore(cfg.databaseUrl);
  try {
    const persona = new PersonaManager(store);
    for (const [key, value] of Object.entries(SEED_FACTS)) await persona.setStatedFact(key, value, "owner");
    console.log(`Seeded ${Object.keys(SEED_FACTS).length} fake owner facts`);
  } finally {
    await store.close?.();
  }
}

async function dropDb(cfg: StagingConfig): Promise<void> {
  if (new URL(cfg.databaseUrl).pathname !== `/${STAGING_DB}`) throw new Error("refusing to drop a database other than the staging one");
  await withAdmin(cfg, (c) => c.query(`DROP DATABASE IF EXISTS ${STAGING_DB} WITH (FORCE)`));
  console.log(`Dropped database ${STAGING_DB}`);
}

function readState(): ScopeState | null {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) as ScopeState;
  } catch {
    return null;
  }
}

function scopeActive(state: ScopeState | null): boolean {
  if (!state) return false;
  return sh([...SCOPE[state.via].ctl, "is-active", "--quiet", `${state.unit}.scope`]).ok;
}

/** The first way to get a cgroup with CPU and memory limits that works on this box. */
function pickScope(): ScopeVia {
  for (const via of ["user", "sudo"] as const) {
    const probe = sh([...SCOPE[via].run, "--scope", "--quiet", "--collect", ...CGROUP_LIMITS, "true"]);
    if (probe.ok) return via;
    console.log(`cgroup scope via ${via}: unavailable (${probe.out.split("\n")[0]})`);
  }
  throw new Error("No cgroup scope available (systemd-run --user or sudo -n systemd-run). Refusing to run staging unconfined beside live.");
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      resolve(false);
    });
    s.once("error", () => resolve(true));
  });
}

function stagingPorts(cfg: StagingConfig): number[] {
  return [cfg.shopPort, cfg.panelPort, cfg.publicPort, cfg.modelPort, cfg.egressPort, cfg.controlPort];
}

async function waitFor(what: string, ms: number, check: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function showScope(state: ScopeState): string {
  const r = sh([...SCOPE[state.via].ctl, "show", `${state.unit}.scope`, "-p", "CPUQuotaPerSecUSec", "-p", "MemoryMax", "-p", "MemoryCurrent", "-p", "ControlGroup"]);
  return r.out.replace(/\n/g, " ");
}

async function start(): Promise<void> {
  ensureEnvFile();
  const cfg = loadStagingConfig();
  const existing = readState();
  if (scopeActive(existing)) {
    console.log(`Staging already running (${existing!.via} scope ${existing!.unit}.scope): ${cfg.panelUrl}`);
    return;
  }
  for (const p of stagingPorts(cfg)) if (!(await portFree(p))) throw new Error(`port ${p} is in use; is another staging running? (npm run staging:stop)`);
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  await prepareDb(cfg);

  const via = pickScope();
  const log = fs.openSync(LOG_PATH, "a");
  fs.writeSync(log, `\n==== staging start ${new Date().toISOString()} (scope via ${via}) ====\n`);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    STAGING_REAL_LLM: process.env.STAGING_REAL_LLM,
    STAGING_LIVE_ENV: LIVE_ENV_PATH,
  };
  const cmd = [...SCOPE[via].run, "--scope", "--quiet", "--collect", `--unit=${SCOPE_UNIT}`, ...CGROUP_LIMITS, path.join(APP_ROOT, "node_modules/.bin/tsx"), "scripts/staging/supervisor.ts"];
  const child = spawn(cmd[0], cmd.slice(1), { cwd: APP_ROOT, env, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  const state: ScopeState = { via, unit: SCOPE_UNIT, startedAt: new Date().toISOString() };
  fs.writeFileSync(STATE_PATH, JSON.stringify(state));

  try {
    await waitFor("the staging panel", 120_000, async () => {
      if (child.exitCode !== null) throw new Error(`staging exited (${child.exitCode}); see ${LOG_PATH}`);
      return (await fetch(`${cfg.panelUrl}/state`)).ok;
    });
  } catch (err) {
    console.error(fs.readFileSync(LOG_PATH, "utf8").split("\n").slice(-30).join("\n"));
    throw err;
  }
  const limits = await fetch(`${cfg.panelUrl}/settings/api/limits`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(STAGING_LIMITS) });
  if (!limits.ok) throw new Error(`saving staging limits failed: ${limits.status} ${await limits.text()}`);
  const status = (await (await fetch(`${cfg.controlUrl}/status`)).json()) as { mode: string; spentUsd: number; capUsd: number };
  console.log(`Staging is up (${via} scope ${SCOPE_UNIT}.scope: ${showScope(state)})`);
  console.log(`  panel   ${cfg.panelUrl}/`);
  console.log(`  public  http://127.0.0.1:${cfg.publicPort}/ (approve, portal, /vapi)`);
  console.log(`  shop    ${cfg.shopUrl}/  (injection pages under /inject/)`);
  console.log(`  model   ${status.mode}${status.mode === "real" ? ` (spent $${status.spentUsd.toFixed(4)} of $${status.capUsd})` : ""}`);
  console.log(`  log     ${LOG_PATH}`);
}

async function stop(): Promise<void> {
  const state = readState();
  if (!scopeActive(state)) {
    console.log("Staging is not running");
    return;
  }
  const r = sh([...SCOPE[state!.via].ctl, "stop", `${state!.unit}.scope`]);
  if (!r.ok) throw new Error(`stopping ${state!.unit}.scope failed: ${r.out}`);
  const cfg = loadStagingConfig();
  await waitFor("staging ports to close", 30_000, async () => (await Promise.all(stagingPorts(cfg).map(portFree))).every(Boolean));
  console.log(`Stopped ${state!.unit}.scope`);
}

async function reset(): Promise<void> {
  ensureEnvFile();
  await stop();
  const cfg = loadStagingConfig();
  await dropDb(cfg);
  await prepareDb(cfg);
  console.log("Staging database recreated. Start it with npm run staging.");
}

async function status(): Promise<void> {
  const state = readState();
  if (!scopeActive(state)) {
    console.log("Staging is not running");
    return;
  }
  const cfg = loadStagingConfig();
  console.log(`Running (${state!.via} scope): ${showScope(state!)}`);
  console.log(JSON.stringify(await (await fetch(`${cfg.controlUrl}/status`)).json()));
}

const commands: Record<string, () => Promise<void>> = { start, stop, reset, status };
const name = process.argv[2] ?? "start";
const command = commands[name];
if (!command) {
  console.error(`usage: tsx scripts/staging.ts [${Object.keys(commands).join("|")}]`);
  process.exit(2);
}
command().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
