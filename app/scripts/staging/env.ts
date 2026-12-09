/**
 * The staging instance's settings: one env file (app/.env.staging), its paths, and the checks
 * that keep it away from the live app. Every staging script reads its ports and URLs from here.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const ENV_FILE = ".env.staging";
export const ENV_PATH = path.join(APP_ROOT, ENV_FILE);
export const EXAMPLE_PATH = path.join(APP_ROOT, ".env.staging.example");
/** Runtime files: browser profile, screenshots, log, scope state, spend ledger. Git-ignored. */
export const STAGING_DIR = path.join(APP_ROOT, ".staging");
export const LOG_PATH = path.join(STAGING_DIR, "staging.log");
export const STATE_PATH = path.join(STAGING_DIR, "scope.json");
export const SPEND_PATH = path.join(STAGING_DIR, "spend.json");

/** The live app's env file, read only for the Postgres server and (STAGING_REAL_LLM=1) the model key. */
export const LIVE_ENV_PATH = process.env.STAGING_LIVE_ENV?.trim() || path.join(APP_ROOT, ".env");

export const STAGING_DB = "agent_app_staging";
export const SCOPE_UNIT = "agent-app-staging";

/** The live app's ports (shop, panel, public, CDP, noVNC, VNC, Postgres): staging never binds or browses them. */
export const LIVE_PORTS: readonly number[] = [4100, 4200, 4300, 9222, 6080, 5900, 55432];

/** Keys that reach real people or paid third parties. Staging refuses to start with any of them set. */
const OUTBOUND_KEYS = [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_ID",
  "VAPI_API_KEY",
  "VAPI_ASSISTANT_ID",
  "VAPI_PHONE_NUMBER_ID",
  "OWNER_PHONE_NUMBER",
  "MAIL_FROM",
  "OWNER_EMAIL",
  "SMTP_HOST",
  "SMTP_USER",
  "SMTP_PASS",
  "PARALLEL_API_KEY",
] as const;

export type EnvMap = Record<string, string>;

export function parseEnvFile(filePath: string): EnvMap {
  const out: EnvMap = {};
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "").trim();
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

/** The staging ports and URLs, parsed once from the env file. */
export interface StagingConfig {
  env: EnvMap;
  databaseUrl: string;
  shopPort: number;
  panelPort: number;
  publicPort: number;
  modelPort: number;
  egressPort: number;
  controlPort: number;
  spendCapUsd: number;
  shopUrl: string;
  panelUrl: string;
  controlUrl: string;
}

function port(env: EnvMap, key: string): number {
  const n = Number(env[key]);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${ENV_FILE}: ${key} must be a port, got "${env[key] ?? ""}"`);
  return n;
}

/**
 * Parses the env file and refuses anything that could touch live or real people: a live port,
 * the live database, the shared browser (BROWSER_CDP), or any outbound credential.
 */
export function loadStagingConfig(env: EnvMap = parseEnvFile(ENV_PATH)): StagingConfig {
  const cfg: StagingConfig = {
    env,
    databaseUrl: env.DATABASE_URL ?? "",
    shopPort: port(env, "SHOP_PORT"),
    panelPort: port(env, "PANEL_PORT"),
    publicPort: port(env, "VAPI_PORT"),
    modelPort: port(env, "STAGING_MODEL_PORT"),
    egressPort: port(env, "STAGING_EGRESS_PORT"),
    controlPort: port(env, "STAGING_CONTROL_PORT"),
    spendCapUsd: Number(env.STAGING_SPEND_CAP_USD ?? "0"),
    shopUrl: "",
    panelUrl: "",
    controlUrl: "",
  };
  cfg.shopUrl = `http://127.0.0.1:${cfg.shopPort}`;
  cfg.panelUrl = `http://127.0.0.1:${cfg.panelPort}`;
  cfg.controlUrl = `http://127.0.0.1:${cfg.controlPort}`;

  const problems: string[] = [];
  const ports = [cfg.shopPort, cfg.panelPort, cfg.publicPort, cfg.modelPort, cfg.egressPort, cfg.controlPort];
  for (const p of ports) if (LIVE_PORTS.includes(p)) problems.push(`port ${p} belongs to the live app`);
  if (new Set(ports).size !== ports.length) problems.push("two staging services share a port");
  let dbName = "";
  try {
    dbName = new URL(cfg.databaseUrl).pathname.replace(/^\//, "");
  } catch {
    problems.push("DATABASE_URL is not a URL");
  }
  if (dbName !== STAGING_DB) problems.push(`DATABASE_URL must name database ${STAGING_DB}, not "${dbName}"`);
  if (env.BROWSER_CDP?.trim()) problems.push("BROWSER_CDP must be empty (that is the owner's logged-in browser)");
  for (const key of OUTBOUND_KEYS) if (env[key]?.trim()) problems.push(`${key} must be empty`);
  if (!(cfg.spendCapUsd > 0)) problems.push("STAGING_SPEND_CAP_USD must be a positive number");
  if (problems.length > 0) throw new Error(`Refusing to run staging (${ENV_PATH}):\n  - ${problems.join("\n  - ")}`);
  return cfg;
}

export function isLivePort(p: number): boolean {
  return LIVE_PORTS.includes(p);
}
