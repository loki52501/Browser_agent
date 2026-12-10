/**
 * The console on its real routers over the fakes: a TaskRunner with a scripted model, a fake
 * browser and the in-memory store, monitored the way main.ts monitors it, with the panel API,
 * /monitor/api and the web build mounted the way main.ts mounts them. No database, no Chromium
 * of the app's own, no model calls.
 *
 *   npm run console:live                  serve until Ctrl-C (PORT, default 5192)
 *   npm run console:live -- --smoke       run web/scripts/console-smoke.mjs against it, then exit
 *
 * Each request plays the same script: a criteria note and two helpers (each looks once, with a
 * screenshot), a question for the owner, a click on "Send message" that needs a one-tap approval,
 * then a finish. Needs the web build (npm run build:web).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { SnapshotOptions } from "../src/adapters/engine/Engine";
import type { LlmAdapter, LlmCallRequest, LlmCallResponse, LlmJsonRequest, LlmJsonResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { createPanelRouter } from "../src/channels/panel/server";
import type { PageFacts, Snapshot, TargetFacts } from "../src/model/types";
import { createMonitor } from "../src/monitor";
import { DeterministicGate } from "../src/runner/gate";
import { ParallelHelperRunner } from "../src/runner/helpers";
import { TaskRunner } from "../src/runner/taskRunner";
import { mountWebPages } from "../src/webPages";
import { FakeEngine, FakeLlm, FakeStore, FakeWebTools } from "../test/fakes";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOP = "http://127.0.0.1:4100";
const LEAD = "claude-opus-5-5";
const HELPER = "claude-haiku-5-5";
/** How long each helper "reads" before it reports, so its card is seen running. */
const HELPER_MS = 2_500;

export const SCRIPT = {
  criteria: "The ball is in the cart at $25 or less",
  briefs: ["Check the ball's price on the shop", "Look for a coupon code"],
  question: "Blue ball or red ball?",
  checked: "Asked the seller for the blue ball",
  summary: "Asked the seller for the blue ball; the shop takes no order without a reply.",
} as const;

const sendMessage: TargetFacts = { kind: "post_submit", formMethod: "post", region: "main", matchedName: true, href: null, containerText: "Send message" };
const plainPage: PageFacts = { moneyInPlay: false, moneySignals: [] };

/** A fake browser whose screenshots are files, as the real one's are. */
class ShotEngine extends FakeEngine {
  override async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    const snap = await super.snapshot(opts);
    if (snap.screenshotPath && snap.screenshotBase64) fs.writeFileSync(snap.screenshotPath, Buffer.from(snap.screenshotBase64, "base64"));
    return snap;
  }
}

const shopEngine = () =>
  new ShotEngine({
    initialUrl: `${SHOP}/`,
    pages: { "/": { title: "Shop", elements: [{ ref: "e1", role: "button", name: "Send message" }], pageText: "Ball $25. Blue or red. Message the seller." } },
    targetFacts: { "Send message": sendMessage },
    pageFacts: plainPage,
  });

let seq = 0;
const use = (name: string, input: Record<string, unknown>): LlmToolUse => ({ id: `toolu_console_${++seq}`, name, input });
const usage = { inputTokens: 2_400, outputTokens: 180, cacheReadTokens: 9_000, cacheWriteTokens: 0 };
const turn = (...toolUses: LlmToolUse[]): Partial<LlmCallResponse> => ({ toolUses, stopReason: "tool_use", model: LEAD, usage });

/** The lead's model: the same script for every request, started again on each task's first turn. */
class ScriptedLead implements LlmAdapter {
  private llm = new FakeLlm();

  async call(req: LlmCallRequest): Promise<LlmCallResponse> {
    if (req.messages.length === 1) this.llm = ScriptedLead.script();
    return this.llm.call(req);
  }

  async completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
    return this.llm.completeJson<T>(req);
  }

  private static script(): FakeLlm {
    return new FakeLlm()
      .queueCall(turn(use("reason", { kind: "criteria", text: SCRIPT.criteria }), use("run_helpers", { helpers: SCRIPT.briefs.map((brief) => ({ brief })) })))
      .queueCall(turn(use("ask_user", { question: SCRIPT.question })))
      .queueCall(turn(use("act", { steps: [{ action: "click", role: "button", name: "Send message" }] })))
      .queueCall(turn(use("reason", { kind: "checked", text: SCRIPT.checked }), use("finish", { status: "could_not", summary: SCRIPT.summary, evidence: [], checkedRefs: [SCRIPT.checked] })))
      .queueJsonData({ verdict: "met", reason: "ok" })
      .queueJsonData({ verdict: "met", reason: "ok" });
  }
}

/** Each helper looks at the shop once with a screenshot, reads for a moment, then reports. */
const helperModel: LlmAdapter = {
  async call(req) {
    const looked = req.messages.length > 1;
    if (looked) await new Promise((r) => setTimeout(r, HELPER_MS));
    const toolUses = looked ? [use("report", { status: "done", report: "Ball $25, no coupon." })] : [use("observe", { includeScreenshot: true })];
    return {
      contentBlocks: toolUses.map((u) => ({ type: "tool_use" as const, ...u })),
      toolUses,
      text: "",
      stopReason: "tool_use",
      usage: { inputTokens: 900, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
      durationMs: 3,
      model: HELPER,
    };
  },
  async completeJson() {
    throw new Error("helpers make no JSON calls here");
  },
};

async function main(): Promise<number> {
  const smoke = process.argv.includes("--smoke");
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "console-live-shots-"));
  const store = new FakeStore();
  const monitor = createMonitor({ env: { MONITOR: "on" }, store, codeVersion: "console-harness" });
  const gate = new DeterministicGate({ shopUrl: SHOP });
  const web = monitor.web(new FakeWebTools({}));
  const helpers = new ParallelHelperRunner({
    llm: monitor.llm(helperModel),
    gate,
    webTools: web,
    makeEngine: () => monitor.engine(shopEngine()),
    screenshotDir: shots,
    telemetry: monitor.telemetry,
  });
  const runner = new TaskRunner({
    store,
    engine: monitor.engine(shopEngine()),
    llm: monitor.llm(new ScriptedLead()),
    shopUrl: SHOP,
    allowRealWeb: false,
    gate,
    webTools: web,
    helpers,
    screenshotDir: shots,
    telemetry: monitor.telemetry,
  });

  const app = express();
  app.use("/monitor/api", monitor.router({ status: () => runner.status(), screenshotDir: shots }));
  mountWebPages(app, (line) => console.warn(line));
  app.use("/", createPanelRouter(runner));
  const server = app.listen(smoke ? 0 : Number(process.env.PORT ?? 5192), "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  console.log(`Console on the fakes at ${base}/`);
  try {
    if (smoke) {
      const child = spawn(process.execPath, [path.join(APP_ROOT, "web/scripts/console-smoke.mjs"), base, "--script", JSON.stringify(SCRIPT), ...process.argv.slice(2).filter((a) => a !== "--smoke")], { stdio: "inherit" });
      return await new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
    }
    await new Promise<void>((resolve) => process.once("SIGINT", () => resolve()));
    return 0;
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await runner.cancelActive().catch(() => false);
    await monitor.stop().catch(() => {});
    fs.rmSync(shots, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`console-live failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exit(1);
  },
);
