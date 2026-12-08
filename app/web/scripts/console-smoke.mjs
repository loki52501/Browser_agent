// Browser smoke test of the console at /, in a headless Chromium of its own, against the app's
// routers over the fakes. Run it with `npm run console:live -- --smoke` in app/ (after
// `npm run build:web`); that harness starts the server and passes its address and script here.
// Usage: node scripts/console-smoke.mjs <base> --script <json> [--shots <dir>]
// CHROME_PATH picks the browser; otherwise /usr/bin/chromium, then Playwright's own Chromium.
import { existsSync, mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const option = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const base = process.argv[2];
const script = JSON.parse(option("--script") ?? "{}");
const shotDir = option("--shots");
const candidates = [process.env.CHROME_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));
if (!base || !script.question) {
  console.error("Run this through `npm run console:live -- --smoke` in app/.");
  process.exit(2);
}

const browser = await chromium.launch({ headless: true, executablePath });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && errors.push(m.text()));
page.on("response", (r) => {
  if (r.status() >= 400) errors.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
});

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${name}\n      ${String(e).split("\n")[0]}`);
  }
}
const shot = async (name) => {
  if (!shotDir) return;
  mkdirSync(shotDir, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shotDir}/console-${name}.png`, fullPage: true });
};
const toast = page.locator(".request-toast");
const goal = `Buy a ball ${Date.now()}`;

await check("The console loads at / in the CATScan shell, idle", async () => {
  await page.goto(`${base}/`);
  await page.getByRole("heading", { name: "CATS Console" }).waitFor({ state: "attached" });
  await page.getByText("Waiting for a task…").waitFor();
  if ((await page.getByRole("link", { name: "Console", exact: true }).getAttribute("aria-current")) !== "page") throw new Error("Console is not the current screen");
  await page.getByText("Live", { exact: true }).first().waitFor();
  await shot("idle");
});

await check("The old panel is still at /legacy", async () => {
  const legacy = await context.newPage();
  await legacy.goto(`${base}/legacy`);
  await legacy.locator("#cmd-form #btn-run").waitFor();
  await legacy.close();
});

await check("Run starts a task: goal, criteria and status show", async () => {
  await page.getByLabel("Message the agent").fill(goal);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await toast.getByText("Started.").waitFor();
  await page.locator(".now-goal", { hasText: goal }).waitFor();
  await page.locator(".notes", { hasText: script.criteria }).waitFor();
  if (await page.getByRole("button", { name: "Stop" }).isDisabled()) throw new Error("Stop is disabled while a task runs");
});

await check("Helper cards show each brief, its step and its latest screenshot", async () => {
  for (const brief of script.briefs) await page.locator(".helper-card", { hasText: brief }).waitFor();
  const img = page.locator(".helper-card img").first();
  await img.waitFor({ timeout: 10_000 });
  await page.waitForFunction((el) => el.complete && el.naturalWidth > 0, await img.elementHandle());
  await shot("helpers");
});

await check("The question banner takes an answer", async () => {
  const banner = page.getByRole("status", { name: "Question" });
  await banner.getByText(script.question).waitFor({ timeout: 15_000 });
  await banner.getByLabel("Your answer").fill("Blue");
  await shot("question");
  await banner.getByRole("button", { name: "Send answer" }).click();
  await toast.getByText("Answer sent.").waitFor();
  await banner.waitFor({ state: "detached" });
});

await check("The approval banner approves with one tap", async () => {
  const banner = page.getByRole("alert", { name: "Approval" });
  await banner.getByText("Needs your approval").waitFor({ timeout: 15_000 });
  await page.locator(".now .status", { hasText: "Needs your approval" }).waitFor();
  await shot("approval");
  await banner.getByRole("button", { name: "Approve" }).click();
  await toast.getByText("Approved.").waitFor();
  await banner.waitFor({ state: "detached" });
});

await check("The finished task shows its result, model calls, tokens and cost", async () => {
  await page.locator(".now-summary", { hasText: script.summary }).waitFor({ timeout: 15_000 });
  await page.locator(".notes", { hasText: script.checked }).waitFor();
  const kpis = await page.locator(".kpis").innerText();
  if (!/Model calls\s*\n\s*[4-9]/.test(kpis)) throw new Error(`model calls: ${kpis.replace(/\s+/g, " ")}`);
  if (!/\$0\.\d*[1-9]/.test(kpis)) throw new Error(`no cost: ${kpis.replace(/\s+/g, " ")}`);
  if (!(await page.getByRole("button", { name: "Stop" }).isDisabled())) throw new Error("Stop is enabled after the task finished");
});

await check("Steps filter and search, timeline and memory fill in", async () => {
  const steps = page.getByRole("tabpanel", { name: "Steps" });
  await steps.getByText('Click "Send message"').waitFor();
  await page.getByRole("group", { name: "Show steps" }).getByRole("button", { name: "Navigate" }).click();
  await steps.getByText("No steps match this filter").waitFor();
  await page.getByRole("group", { name: "Show steps" }).getByRole("button", { name: "All" }).click();
  await steps.getByLabel("Filter steps").fill("send message");
  await steps.getByText('Click "Send message"').waitFor();
  await shot("finished");
  await page.getByRole("tab", { name: /Timeline/ }).click();
  await page.getByRole("tabpanel", { name: "Timeline" }).getByText(/Task finished/).waitFor();
  await page.getByRole("tab", { name: /Memory/ }).click();
  await page.getByRole("tabpanel", { name: "Memory" }).getByText(script.criteria).waitFor();
});

await check("The live browser picture: address, copy, interval, pause, refresh, expand", async () => {
  const pane = page.getByRole("region", { name: "The agent's browser" });
  const img = pane.getByAltText("The agent's browser, live");
  await img.waitFor();
  await pane.locator(".browser-url", { hasText: "127.0.0.1:4100" }).waitFor();
  await pane.getByRole("button", { name: "Copy" }).click();
  await toast.getByText("Copied the page address.").waitFor();
  await pane.getByLabel("Refresh interval").selectOption("500");
  await pane.getByRole("button", { name: "Pause" }).click();
  await pane.getByText("Paused", { exact: true }).waitFor();
  await pane.getByRole("button", { name: "Resume" }).click();
  await pane.getByRole("button", { name: "Refresh" }).click();
  await pane.getByRole("button", { name: "Expand" }).click();
  await pane.getByRole("button", { name: "Split evenly" }).waitFor();
  await pane.getByText(/Updated \d+\.\d s ago/).waitFor();
});

await check("Replay last answers with a line", async () => {
  const answered = page.waitForResponse((r) => r.url().endsWith("/api/replay"));
  await page.getByRole("button", { name: "Replay last" }).click();
  const body = await (await answered).json();
  await toast.getByText(body.ok ? "Replaying the last skill." : body.message ?? /No saved skill|Could not replay|running/).waitFor();
});

await check("Recent runs come from the database and open the trace in CATScan", async () => {
  const row = page.locator("table.runs tbody tr", { hasText: goal });
  await row.waitFor({ timeout: 15_000 });
  if (!/\$0\.\d/.test(await row.innerText())) throw new Error(`no cost in the row: ${await row.innerText()}`);
  await shot("runs");
  await row.getByRole("link", { name: goal }).click();
  await page.waitForURL(/\/monitor\/traces\/[^?]+/);
  await page.locator(".tl-row").nth(3).waitFor();
});

await check("No page errors", async () => {
  if (errors.length) throw new Error(errors.join(" | "));
});

await browser.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
