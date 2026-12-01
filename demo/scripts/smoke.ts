import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { Approvals } from "../src/approvals";
import { loadConfig } from "../src/config";
import { AgentBrowserEngine } from "../src/engine/agentBrowser";
import { EventBus } from "../src/events";
import { AnthropicPlanner } from "../src/planner/anthropic";
import { FileRecipes } from "../src/recipes";
import { Runner } from "../src/runner";
import { startShop } from "../src/shop/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoRoot = path.resolve(__dirname, "..");
const envPath = path.join(demoRoot, ".env");
if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const profileDir = path.join(demoRoot, ".profile");

async function runBasicSmoke() {
  const config = loadConfig(process.env);
  const shop = await startShop(0, config.shopCurrency);
  const engine = new AgentBrowserEngine({
    allowedOrigin: shop.url,
    chromePath: config.chromePath,
    profileDir,
    session: "demo-smoke",
  });

  try {
    await engine.start();
    await engine.open(shop.url);
    const snap = await engine.snapshot();
    console.log("Snapshot:", JSON.stringify(snap, null, 2));

    const outcomes = await engine.act([
      { action: "click", role: "link", name: "Grade-A English Willow Bat" },
    ]);
    console.log("Act outcomes:", JSON.stringify(outcomes, null, 2));

    const newUrl = await engine.url();
    console.log("New URL:", newUrl);
  } finally {
    await engine.stop();
    await shop.close();
  }
}

async function runAiSmoke() {
  const config = loadConfig(process.env);
  if (!config.anthropicApiKey) {
    throw new Error("ANTHROPIC_API_KEY must be set in demo/.env to run smoke --ai");
  }
  const profile = JSON.parse(fs.readFileSync(path.join(demoRoot, "profile.json"), "utf8"));
  const shop = await startShop(0, config.shopCurrency);
  const engine = new AgentBrowserEngine({
    allowedOrigin: shop.url,
    chromePath: config.chromePath,
    profileDir,
    session: "demo-smoke-ai",
  });
  const planner = new AnthropicPlanner({
    apiKey: config.anthropicApiKey,
    model: config.plannerModel,
  });
  const approvals = new Approvals(config.approvalTimeoutMs);
  const bus = new EventBus();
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

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  bus.on((e) => {
    console.log(JSON.stringify(e));
    if (e.type === "approval-requested") {
      rl.question(`${e.summary} [y/n]: `, (ans) => {
        const decision = ans.trim().toLowerCase().startsWith("y") ? "approve" : "cancel";
        approvals.resolve(e.approvalId, decision);
      });
    }
  });

  try {
    await engine.start();
    runner.start(
      "Buy the Grade-A English Willow bat, short handle, and ship it to my office",
      "terminal",
    );
    await runner.idle();
    const last = bus.history().at(-1);
    if (last && last.type === "task-finished") {
      console.log(`Totals: status=${last.status} aiCalls=${last.aiCalls} ms=${last.ms} summary=${last.summary}`);
    }
  } finally {
    rl.close();
    await engine.stop();
    await shop.close();
  }
}

async function main() {
  if (process.argv.includes("--ai")) {
    await runAiSmoke();
  } else {
    await runBasicSmoke();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
