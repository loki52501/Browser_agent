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
import { startPanel } from "./panel/server";
import { AnthropicPlanner } from "./planner/anthropic";
import { FileRecipes } from "./recipes";
import { Runner } from "./runner";
import { startShop } from "./shop/server";
import type { TaskEvent } from "./types";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoRoot = path.resolve(__dirname, "..");
const envPath = path.join(demoRoot, ".env");
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

function formatEventLine(e: TaskEvent): string {
  switch (e.type) {
    case "task-started":
      return `[${e.channel}/${e.mode}] started: ${e.goal}`;
    case "ai-call":
      return `[ai] call #${e.count} (${e.ms} ms)`;
    case "step":
      return `[step #${e.index + 1}] ${e.ok ? "ok" : "fail"} ${e.step.action} ${e.step.role} "${e.step.name}" (${e.ms} ms)`;
    case "approval-requested":
      return `[approval] ${e.summary}`;
    case "approval-resolved":
      return `[approval] ${e.decision}`;
    case "task-finished":
      return `[done] status=${e.status} mode=${e.mode} aiCalls=${e.aiCalls} ms=${e.ms} — ${e.summary}`;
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
  const panel = await startPanel(config.panelPort, bus);
  const engine = new AgentBrowserEngine({
    allowedOrigin: shop.url,
    chromePath: config.chromePath,
    profileDir: path.join(demoRoot, ".profile"),
    session: "demo",
  });
  await engine.start();

  const planner = new AnthropicPlanner({
    apiKey: config.anthropicApiKey,
    model: config.plannerModel,
  });
  const approvals = new Approvals(config.approvalTimeoutMs);
  const recipes = new FileRecipes(path.join(demoRoot, "recipes"));
  const runner = new Runner({
    engine,
    planner,
    approvals,
    bus,
    recipes,
    shopUrl: shop.url,
    profile,
  });

  bus.on((e) => console.log(formatEventLine(e)));

  console.log(`Shop:  ${shop.url}`);
  console.log(`Panel: ${panel.url}`);

  let telegramHandle: { stop(): void } | undefined;
  if (config.telegramBotToken) {
    telegramHandle = startTelegram({
      api: httpTelegramApi(config.telegramBotToken),
      ownerChatId: config.telegramChatId,
      runner,
      approvals,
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
      bus,
    });
    console.log(`Vapi webhook: http://127.0.0.1:${config.vapiPort}/vapi`);
  }

  startTerminal({ runner, approvals, bus });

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
