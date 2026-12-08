// Browser smoke test of the built site on the mock data, in a headless Chromium of its own.
// Usage: npm run build && node scripts/smoke.mjs [--shots] [--dark]
// CHROME_PATH picks the browser; otherwise Playwright's own Chromium, then /usr/bin/chromium.
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { startServer } from "./serve.mjs";

const shots = process.argv.includes("--shots");
const dark = process.argv.includes("--dark");
const shotDir = fileURLToPath(new URL("../screenshots/", import.meta.url));
const candidates = [process.env.CHROME_PATH, "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));

const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true, executablePath });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: dark ? "dark" : "light" });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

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
  if (!shots) return;
  mkdirSync(shotDir, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${shotDir}${name}${dark ? "-dark" : ""}.png`, fullPage: true });
};

await check("Overview loads with the CATS strip, the layer map and numbers that open traces", async () => {
  await page.goto(`${base}/monitor?range=7d`);
  await page.getByRole("heading", { name: "Overview" }).waitFor();
  await page.locator(".cats-strip.hero").waitFor();
  await page.locator(".layer-map .layer-col").nth(3).waitFor();
  const n = await page.locator("a.metric").count();
  if (n < 5) throw new Error(`only ${n} metrics link to traces`);
  await shot("overview");
});

await check("A metric opens its traces with the filter in the address", async () => {
  await page.locator("a.metric", { hasText: "Done" }).click();
  await page.waitForURL(/\/monitor\/traces\?.*status=failed/);
  await page.locator("table.data tbody tr").first().waitFor();
  await page.goto(`${base}/monitor/traces?range=7d&groupBy=codeVersion`);
  await page.locator("table.data tbody tr").nth(3).waitFor();
  await shot("traces");
});

let traceUrl = "";
await check("A trace opens with its timeline", async () => {
  // A finished request with helpers and a script shows the most; fall back to any with helpers.
  await page.goto(`${base}/monitor/traces?range=7d&tool=run_helpers&scripts=with&status=done`);
  await page.locator("table.data, .state").first().waitFor();
  if ((await page.locator("table.data tbody tr").count()) === 0) await page.goto(`${base}/monitor/traces?range=7d&tool=run_helpers&status=done`);
  await page.locator("table.data tbody tr td.goal a").first().click();
  await page.waitForURL(/\/monitor\/traces\/[^?]+/);
  await page.locator(".tl-row").nth(5).waitFor();
  traceUrl = page.url();
});

await check("A model span shows its prompt and reply", async () => {
  await page.locator('.tl-row[data-kind="llm"]').first().click();
  const prompt = page.getByLabel("Prompt", { exact: true });
  await prompt.waitFor();
  if (!(await prompt.innerText()).includes("Goal:")) throw new Error("prompt has no goal line");
  await page.getByRole("tab", { name: "Reply" }).click();
  await page.getByLabel("Reply", { exact: true }).waitFor();
});

await check("A tool span shows its input and result", async () => {
  await page.locator('.tl-row[data-kind="tool"]').first().click();
  const result = page.getByLabel("Result", { exact: true });
  await result.waitFor();
  if ((await result.innerText()).trim().length < 5) throw new Error("empty result");
  await page.getByRole("tab", { name: "Input" }).click();
  await page.getByLabel("Input", { exact: true }).waitFor();
  await shot("trace");
});

await check("A script shows its code and calls", async () => {
  await page.goto(`${base}/monitor/scripts?range=7d`);
  await page.locator(".dist").waitFor();
  await shot("scripts");
  // Prefer a script that ran calls side by side.
  const parallel = page.locator("table.data tbody tr", { hasText: /at once|side by side/ });
  await ((await parallel.count()) ? parallel.first() : page.locator("table.data tbody tr").first()).click();
  await page.waitForURL(/\/monitor\/scripts\/[^?]+/);
  const code = page.getByLabel("Script code");
  await code.waitFor();
  if (!/await (open|search|read|parallel)\(/.test(await code.innerText())) throw new Error("code has no primitive call");
  const calls = await page.locator("ol.calls li").count();
  if (calls < 2) throw new Error(`only ${calls} calls`);
  await shot("script");
});

await check("A script call opens in its trace", async () => {
  await page.locator("ol.calls li a").first().click();
  await page.waitForURL(/\/monitor\/traces\/.+span=/);
  await page.locator('.tl-row[aria-selected="true"]').waitFor();
});

await check("Settings lists providers and refuses a model without tool calling as orchestrator", async () => {
  await page.goto(`${base}/settings`);
  for (const p of ["anthropic", "openrouter", "ollama-local"]) await page.locator(`[data-provider="${p}"]`).waitFor();
  const select = page.getByLabel("Orchestrator model");
  await select.selectOption("ollama-local::gemma3:27b");
  const alert = page.locator('[data-role="orchestrator"] [role="alert"]');
  await alert.waitFor();
  if (!(await alert.innerText()).includes("can't call tools")) throw new Error(`message was: ${await alert.innerText()}`);
  if (!(await page.getByRole("button", { name: "Save roles" }).isDisabled())) throw new Error("Save roles is not disabled");
  await shot("settings");
  await select.selectOption("anthropic::claude-sonnet-5-5");
  if (await alert.count()) throw new Error("refusal stayed after a tool-calling model was picked");
});

await check("Memory role accepts a model without tool calling", async () => {
  await page.getByLabel("Memory model").selectOption("ollama-local::gemma3:27b");
  if (await page.locator('[data-role="memory"] [role="alert"]').count()) throw new Error("memory role refused gemma");
  await page.getByRole("button", { name: "Save roles" }).click();
  await page.getByText("Saved. The next model call").waitFor();
});

await check("A provider can be added; a bad base URL is refused", async () => {
  await page.getByRole("button", { name: "Add provider" }).click();
  const form = page.getByRole("form", { name: "Add provider" });
  await form.getByLabel("Name").fill("Groq");
  await form.getByLabel("Base URL").fill("api.groq.com/openai/v1");
  await form.getByLabel("Model id").fill("llama-4-scout");
  await form.getByRole("button", { name: "Add provider" }).click();
  await form.getByText("The base URL must start with").waitFor();
  await form.getByLabel("Base URL").fill("https://api.groq.com/openai/v1");
  await form.getByRole("button", { name: "Add provider" }).click();
  await page.locator('[data-provider="groq"]').waitFor();
  await page.locator('[data-provider="groq"]').getByRole("button", { name: "Test connection" }).click();
  await page.locator('[data-provider="groq"]').getByText(/^Failed: 401/).waitFor();
});

await check("Empty and error states", async () => {
  await page.goto(`${base}/monitor?mock=empty`);
  await page.getByText(/No requests/).waitFor();
  await page.goto(`${base}/monitor/traces?mock=fail`);
  await page.getByText("This view could not load").waitFor();
  await page.getByRole("button", { name: "Try again" }).waitFor();
});

await check("Every screen renders without a page error", async () => {
  for (const s of ["models", "tools", "channels", "store", "system"]) {
    await page.goto(`${base}/monitor/${s}?range=7d`);
    await page.locator(".metrics").waitFor();
    await shot(s);
  }
  if (traceUrl) await page.goto(traceUrl);
  if (errors.length) throw new Error(errors.join(" | "));
});

await browser.close();
server.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
