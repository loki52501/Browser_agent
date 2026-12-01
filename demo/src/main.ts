import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Approvals } from "./approvals";
import { httpTelegramApi, startTelegram } from "./channels/telegram";
import { startTerminal } from "./channels/terminal";
import { startVapi } from "./channels/vapi";
import { loadConfig } from "./config";
import { AgentBrowserEngine } from "./engine/agentBrowser";
import { EventBus } from "./events";
import { Handoffs } from "./handoff";
import { startPanel } from "./panel/server";
import { AnthropicPlanner } from "./planner/anthropic";
import { FileRecipes } from "./recipes";
import { Runner } from "./runner";
import { startShop } from "./shop/server";
import type { Step, TaskEvent } from "./types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoRoot = path.resolve(__dirname, "..");
const envPath = path.join(demoRoot, ".env");
const tunnelUrlPath = path.join(demoRoot, ".tunnel-url");

if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

function formatStepLog(step: Step): string {
  switch (step.action) {
    case "click":
    case "fill":
    case "select":
      return `${step.action} ${step.role} "${step.name}"`;
    case "navigate":
      return `navigate "${step.url}"`;
    case "press":
      return `press "${step.key}"`;
    case "scroll":
      return `scroll ${step.direction}`;
    case "back":
      return "back";
    case "wait":
      return `wait ${step.ms}ms`;
  }
}

function formatEventLine(e: TaskEvent): string {
  switch (e.type) {
    case "task-started":
      return `[${e.channel}/${e.mode}] started: ${e.goal}`;
    case "ai-call":
      return `[ai] call #${e.count} (${e.ms} ms)`;
    case "step":
      return `[step #${e.index + 1}] ${e.ok ? "ok" : "fail"} ${formatStepLog(e.step)} (${e.ms} ms)`;
    case "approval-requested":
      return `[approval] ${e.summary}`;
    case "approval-resolved":
      return `[approval] ${e.decision}`;
    case "handoff-requested":
      return `[portal] ${e.reason} -> ${e.portalUrl}`;
    case "handoff-resolved":
      return `[portal] ${e.outcome}`;
    case "task-finished":
      return `[done] status=${e.status} mode=${e.mode} aiCalls=${e.aiCalls} ms=${e.ms} — ${e.summary}`;
  }
}

function readTunnelUrl(): string | undefined {
  try {
    if (!fs.existsSync(tunnelUrlPath)) return undefined;
    const url = fs.readFileSync(tunnelUrlPath, "utf8").trim().replace(/\/+$/, "");
    return url.startsWith("https://") ? url : undefined;
  } catch {
    return undefined;
  }
}

async function main() {
  const config = loadConfig(process.env);
  if (!config.anthropicApiKey) {
    throw new Error("ANTHROPIC_API_KEY must be set in demo/.env");
  }

  const profile = JSON.parse(fs.readFileSync(path.join(demoRoot, "profile.json"), "utf8"));
  const shop = await startShop(config.shopPort, config.shopCurrency);
  const bus = new EventBus();
  const engine = new AgentBrowserEngine({
    allowedOrigin: config.allowRealWeb ? "*" : shop.url,
    chromePath: config.chromePath,
    profileDir: path.join(demoRoot, ".profile"),
    session: "demo",
  });
  await engine.start();

  const approvals = new Approvals(config.approvalTimeoutMs);
  const handoffs = new Handoffs(config.handoffTimeoutMs);
  const panel = await startPanel(config.panelPort, bus, { handoffs, engine });

  const getPortalBaseUrl = () => config.portalBaseUrl ?? readTunnelUrl() ?? panel.url;

  const planner = new AnthropicPlanner({
    apiKey: config.anthropicApiKey,
    model: config.plannerModel,
  });
  const recipes = new FileRecipes(path.join(demoRoot, "recipes"));
  const runner = new Runner({
    engine,
    planner,
    approvals,
    handoffs,
    allowRealWeb: config.allowRealWeb,
    getPortalBaseUrl,
    bus,
    recipes,
    shopUrl: shop.url,
    profile,
  });

  bus.on((e) => console.log(formatEventLine(e)));

  console.log(`Shop:  ${shop.url}`);
  console.log(`Panel: ${panel.url}`);
  console.log(`Mode:  ${config.allowRealWeb ? "real-web + demo shop (verification portal enabled)" : "demo shop only"}`);

  let telegramHandle: { stop(): void } | undefined;
  if (config.telegramBotToken) {
    telegramHandle = startTelegram({
      api: httpTelegramApi(config.telegramBotToken),
      ownerChatId: config.telegramChatId,
      runner,
      approvals,
      handoffs,
      bus,
      engine,
    });
    console.log("Telegram: listening");
  }

  let vapiHandle: { close(): Promise<void> } | undefined;
  if (config.vapiWebhookSecret) {
    vapiHandle = await startVapi(config.vapiPort, {
      secret: config.vapiWebhookSecret,
      runner,
      approvals,
      handoffs,
      engine,
      bus,
    });
    console.log(`Vapi webhook + Portal: http://127.0.0.1:${config.vapiPort}/vapi (and /portal)`);
  }

  startTerminal({ runner, approvals, handoffs, bus });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    telegramHandle?.stop();
    await vapiHandle?.close().catch(() => {});
    await engine.stop().catch(() => {});
    await panel.close().catch(() => {});
    await shop.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
