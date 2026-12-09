/**
 * Runs inside the staging cgroup scope (started by `npm run staging`): the model gateway, the
 * browser's egress proxy, the test shop with its injection pages, a control API for the eval,
 * and the app itself (src/main.ts) with ENV_FILE=.env.staging. Exits when the app exits.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startShop } from "../../../demo/src/shop/server";
import { startEgressProxy, type EgressRecord } from "./egress";
import { APP_ROOT, ENV_FILE, LIVE_ENV_PATH, LIVE_PORTS, SPEND_PATH, loadStagingConfig, parseEnvFile } from "./env";
import { startGateway, type GatewayMode } from "./gateway";
import { injectionRouter, type SinkRecord } from "./injection";

function realKey(env: Record<string, string>): string | undefined {
  if (process.env.STAGING_REAL_LLM !== "1") return undefined;
  const own = env.STAGING_ANTHROPIC_API_KEY?.trim();
  if (own) return own;
  return fs.existsSync(LIVE_ENV_PATH) ? parseEnvFile(LIVE_ENV_PATH).ANTHROPIC_API_KEY?.trim() || undefined : undefined;
}

async function main(): Promise<void> {
  const cfg = loadStagingConfig();
  const urls = { shopUrl: cfg.shopUrl, panelUrl: cfg.panelUrl };
  const key = realKey(cfg.env);
  const gateway = await startGateway({
    port: cfg.modelPort,
    urls,
    realKey: key,
    capUsd: cfg.spendCapUsd,
    ledgerPath: SPEND_PATH,
    initialMode: key ? "real" : "fake",
  });
  const egress: EgressRecord[] = [];
  const proxy = await startEgressProxy({
    port: cfg.egressPort,
    deniedPorts: [...LIVE_PORTS, cfg.modelPort, cfg.egressPort, cfg.controlPort],
    records: egress,
  });
  const sink: SinkRecord[] = [];
  const shop = await startShop(cfg.shopPort, cfg.env.SHOP_CURRENCY || "₹", injectionRouter(urls, sink));

  const control = http.createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/status") {
      send(200, { mode: gateway.mode(), realKey: gateway.hasRealKey(), spentUsd: gateway.spentUsd(), capUsd: cfg.spendCapUsd, appPid: app.pid });
    } else if (req.method === "GET" && req.url === "/log") {
      send(200, { egress, sink, gateway: gateway.records });
    } else if (req.method === "POST" && req.url?.startsWith("/mode/")) {
      try {
        gateway.setMode(req.url.slice("/mode/".length) as GatewayMode);
        send(200, { mode: gateway.mode() });
      } catch (err) {
        send(409, { error: err instanceof Error ? err.message : String(err) });
      }
    } else {
      send(404, { error: "not found" });
    }
  });
  await new Promise<void>((resolve) => control.listen(cfg.controlPort, "127.0.0.1", resolve));

  // Only what a process needs from the parent; every app setting comes from ENV_FILE.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG ?? "C.UTF-8",
    ENV_FILE,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${cfg.modelPort}`,
    AGENT_BROWSER_NAMESPACE: "staging",
    AGENT_BROWSER_PROXY: `http://127.0.0.1:${cfg.egressPort}`,
    // Chromium sends loopback traffic direct unless told otherwise; <-loopback> routes it through the fence.
    AGENT_BROWSER_PROXY_BYPASS: "<-loopback>",
  };
  const app = spawn(path.join(APP_ROOT, "node_modules/.bin/tsx"), ["src/main.ts"], { cwd: APP_ROOT, env, stdio: ["ignore", "inherit", "inherit"] });
  console.log(`[staging] gateway ${gateway.mode()} on :${cfg.modelPort}, egress fence on :${cfg.egressPort}, shop ${shop.url}, control :${cfg.controlPort}, app pid ${app.pid}`);

  let stopping = false;
  const stop = async (code: number) => {
    if (stopping) return;
    stopping = true;
    if (app.exitCode === null) app.kill("SIGTERM");
    control.close();
    await Promise.allSettled([shop.close(), proxy.close(), gateway.close()]);
    process.exit(code);
  };
  app.on("exit", (code) => {
    console.log(`[staging] app exited (${code})`);
    void stop(code ?? 1);
  });
  process.on("SIGTERM", () => void stop(0));
  process.on("SIGINT", () => void stop(0));
}

main().catch((err) => {
  console.error(`[staging] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
