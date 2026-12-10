import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { startShop } from "../../demo/src/shop/server";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import type { Engine, SnapshotOptions } from "../src/adapters/engine/Engine";
import { filterElementsByQuery, redactSnapshot } from "../src/adapters/engine/redaction";
import { AnthropicLlm } from "../src/adapters/llm/anthropic";
import type { LlmCallRequest, LlmCallResponse, LlmToolUse } from "../src/adapters/llm/Llm";
import { generateTotpCode } from "../src/auth/crypto";
import { AuthServiceImpl } from "../src/auth/service";
import { PersonaManager } from "../src/model/memory/persona";
import { TwoStageRetriever } from "../src/model/memory/retrieval";
import { DefaultSignatureBuilder } from "../src/model/memory/signature";
import { SkillManager } from "../src/model/memory/skills";
import { createPgStores, ownerUserId } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";
import type { PageElement, Snapshot, Step, StepOutcome } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { detectVerificationGate } from "../src/runner/handoff";
import { TaskRunner } from "../src/runner/taskRunner";
import { FakeLlm, FakeStore } from "../test/fakes";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const DEFAULT_CHROME_PATH =
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const DEFAULT_SMOKE_GOAL =
  "Buy the Grade-A English Willow bat, short handle, and ship it to my office";

function decodeHtml(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&middot;/g, "·")
    .replace(/&mdash;/g, "—")
    .replace(/\s+/g, " ")
    .trim();
}

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = normalized.slice(0, eqIdx).trim();
    const rawVal = normalized.slice(eqIdx + 1).trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal.replace(/\s+#.*$/, "").trim();
    if (key && process.env[key] === undefined) {
      process.env[key] = unquoted;
    }
  }
}

interface ParsedHtmlControls {
  title: string;
  elements: PageElement[];
  pageText: string;
  linksByName: Map<string, string>;
  fieldNamesByLabel: Map<string, string>;
  formsByButtonName: Map<string, { action: string; method: string; fieldNames: string[] }>;
}

function parseShopHtml(html: string): ParsedHtmlControls {
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtml(titleMatch[1]) : "";

  const elements: PageElement[] = [];
  const linksByName = new Map<string, string>();
  const fieldNamesByLabel = new Map<string, string>();
  const formsByButtonName = new Map<
    string,
    { action: string; method: string; fieldNames: string[] }
  >();
  const labelsByFor = new Map<string, string>();
  let refIdx = 0;
  const nextRef = () => `e${(refIdx += 1)}`;

  for (const m of html.matchAll(/<label\b[^>]*for="([^"]+)"[^>]*>([\s\S]*?)<\/label>/gi)) {
    labelsByFor.set(m[1], decodeHtml(m[2]));
  }

  for (const m of html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = decodeHtml(m[1]);
    const name = decodeHtml(m[2].replace(/<[^>]+>/g, ""));
    if (name) {
      elements.push({ ref: nextRef(), role: "link", name });
      linksByName.set(name.toLowerCase(), href);
    }
  }

  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const formAttrs = m[1];
    const formBody = m[2];
    const actionMatch = formAttrs.match(/action="([^"]*)"/i);
    const methodMatch = formAttrs.match(/method="([^"]*)"/i);
    const action = actionMatch ? decodeHtml(actionMatch[1]) : "";
    const method = (methodMatch ? methodMatch[1] : "post").toLowerCase();
    const fieldNames: string[] = [];

    for (const inp of formBody.matchAll(/<input\b([^>]*)>/gi)) {
      const attrs = inp[1];
      const id = attrs.match(/id="([^"]+)"/i)?.[1] ?? "";
      const name = attrs.match(/name="([^"]+)"/i)?.[1] ?? id;
      const label = labelsByFor.get(id) ?? name;
      if (name) {
        fieldNames.push(name);
        fieldNamesByLabel.set(label.toLowerCase(), name);
        fieldNamesByLabel.set(name.toLowerCase(), name);
        elements.push({ ref: nextRef(), role: "textbox", name: label });
      }
    }

    for (const sel of formBody.matchAll(/<select\b([^>]*)>/gi)) {
      const attrs = sel[1];
      const id = attrs.match(/id="([^"]+)"/i)?.[1] ?? "";
      const name = attrs.match(/name="([^"]+)"/i)?.[1] ?? id;
      const label = labelsByFor.get(id) ?? name;
      if (name) {
        fieldNames.push(name);
        fieldNamesByLabel.set(label.toLowerCase(), name);
        fieldNamesByLabel.set(name.toLowerCase(), name);
        elements.push({ ref: nextRef(), role: "select", name: label });
      }
    }

    for (const btn of formBody.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
      const btnName = decodeHtml(btn[1].replace(/<[^>]+>/g, ""));
      if (btnName) {
        elements.push({ ref: nextRef(), role: "button", name: btnName });
        formsByButtonName.set(btnName.toLowerCase(), {
          action,
          method,
          fieldNames: [...fieldNames],
        });
      }
    }
  }

  const bodyMatch = html.match(/<main>([\s\S]*?)<\/main>/i);
  const rawBody = bodyMatch ? bodyMatch[1] : html;
  const pageText = decodeHtml(
    rawBody
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  );

  return {
    title,
    elements,
    pageText,
    linksByName,
    fieldNamesByLabel,
    formsByButtonName,
  };
}

/**
 * Lightweight real-HTTP `Engine` driving the live Willow & Co. Express server
 * via `fetch` with session cookies and HTML control parsing.
 */
class HttpShopEngine implements Engine {
  private readonly allowedOrigin: string;
  private readonly cookies = new Map<string, string>();
  private readonly formValues = new Map<string, string>();
  private readonly history: string[] = [];
  private currentUrl = "about:blank";
  private currentHtml = "";

  constructor(allowedOrigin: string) {
    this.allowedOrigin = new URL(allowedOrigin).origin;
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  async open(url: string): Promise<void> {
    await this.requestUrl(url, { method: "GET" }, true);
  }

  async url(): Promise<string> {
    return this.currentUrl;
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    const parsed = parseShopHtml(this.currentHtml);
    const redacted = redactSnapshot({
      url: this.currentUrl,
      title: parsed.title,
      elements: parsed.elements,
      pageText: parsed.pageText,
    });
    const elements = opts.query?.trim()
      ? filterElementsByQuery(redacted.elements, opts.query)
      : redacted.elements;

    return {
      url: redacted.url,
      title: redacted.title,
      elements,
      pageText: redacted.pageText,
      ...(redacted.hasSensitiveValue ? { hasSensitiveValue: true } : {}),
      ...(redacted.redactedFields.length > 0
        ? { redactedFields: redacted.redactedFields }
        : {}),
    };
  }

  async act(steps: Step[]): Promise<StepOutcome[]> {
    const outcomes: StepOutcome[] = [];
    for (const step of steps) {
      const started = Date.now();
      try {
        await this.executeStep(step);
        outcomes.push({ step, ok: true, status: "ok", ms: Date.now() - started });
      } catch (err) {
        outcomes.push({
          step,
          ok: false,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
          ms: Date.now() - started,
        });
        break;
      }
    }
    return outcomes;
  }

  async screenshot(_filePath: string): Promise<void> {}

  async screenshotBuffer(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async viewport(): Promise<{ width: number; height: number }> {
    return { width: 1280, height: 720 };
  }

  async mouseClick(_x: number, _y: number): Promise<void> {}
  async mouseWheel(_deltaY: number): Promise<void> {}
  async insertText(_text: string): Promise<void> {}
  async pressKey(_key: string): Promise<void> {}

  async reload(): Promise<void> {
    if (this.currentUrl !== "about:blank") {
      await this.requestUrl(this.currentUrl, { method: "GET" }, false);
    }
  }

  async goBack(): Promise<void> {
    const prev = this.history.pop();
    if (prev) {
      await this.requestUrl(prev, { method: "GET" }, false);
    }
  }

  private async executeStep(step: Step): Promise<void> {
    const parsed = parseShopHtml(this.currentHtml);
    switch (step.action) {
      case "navigate":
        await this.open(step.url);
        return;
      case "back":
        await this.goBack();
        return;
      case "wait":
        await new Promise((r) => setTimeout(r, Math.min(200, Math.max(0, step.ms))));
        return;
      case "scroll":
      case "press":
        return;
      case "fill":
      case "select": {
        const fieldName = parsed.fieldNamesByLabel.get(step.name.trim().toLowerCase());
        if (!fieldName) {
          throw new Error(`Control "${step.name}" not found on ${this.currentUrl}`);
        }
        this.formValues.set(fieldName, step.value);
        return;
      }
      case "click": {
        const key = step.name.trim().toLowerCase();
        if (step.role === "link") {
          const href = parsed.linksByName.get(key);
          if (!href) {
            throw new Error(`Link "${step.name}" not found on ${this.currentUrl}`);
          }
          await this.open(new URL(href, this.currentUrl).toString());
          return;
        }
        const form = parsed.formsByButtonName.get(key);
        if (!form) {
          const href = parsed.linksByName.get(key);
          if (href) {
            await this.open(new URL(href, this.currentUrl).toString());
            return;
          }
          throw new Error(`Button "${step.name}" not found on ${this.currentUrl}`);
        }
        const params = new URLSearchParams();
        for (const fn of form.fieldNames) {
          params.set(fn, this.formValues.get(fn) ?? "");
        }
        const actionUrl = new URL(form.action || this.currentUrl, this.currentUrl).toString();
        await this.requestUrl(
          actionUrl,
          {
            method: form.method.toUpperCase(),
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString(),
          },
          true
        );
      }
    }
  }

  private captureCookies(headers: Headers): void {
    const setCookies =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")!]
          : [];
    for (const raw of setCookies) {
      const pair = raw.split(";")[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) {
        this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  private cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  private async requestUrl(
    targetUrl: string,
    init: RequestInit,
    pushHistory: boolean
  ): Promise<void> {
    let url = targetUrl;
    let nextInit: RequestInit = { ...init, redirect: "manual" };

    for (let hops = 0; hops < 6; hops += 1) {
      const parsed = new URL(url);
      if (parsed.origin !== this.allowedOrigin) {
        throw new Error(`Blocked origin outside ${this.allowedOrigin}: ${url}`);
      }
      const headers = new Headers(nextInit.headers);
      const cookie = this.cookieHeader();
      if (cookie) headers.set("Cookie", cookie);

      const res = await fetch(url, { ...nextInit, headers });
      this.captureCookies(res.headers);

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) break;
        url = new URL(location, url).toString();
        nextInit = { method: "GET", redirect: "manual" };
        continue;
      }

      if (res.status >= 400) {
        this.currentHtml = await res.text();
        throw new Error(`HTTP ${res.status} from ${url}`);
      }

      if (pushHistory && this.currentUrl !== "about:blank" && this.currentUrl !== url) {
        this.history.push(this.currentUrl);
      }
      this.currentUrl = url;
      this.currentHtml = await res.text();
      this.formValues.clear();
      return;
    }
    throw new Error(`Too many redirects for ${targetUrl}`);
  }
}

async function seedOwnerProfile(persona: PersonaManager): Promise<void> {
  const existing = await persona.getStatedFacts();
  if (existing.length > 0) return;

  const demoProfilePath = path.resolve(APP_ROOT, "../demo/profile.json");
  if (fs.existsSync(demoProfilePath)) {
    const profile = JSON.parse(fs.readFileSync(demoProfilePath, "utf8")) as Record<
      string,
      unknown
    >;
    await persona.importProfileFacts(profile);
    return;
  }

  await persona.importProfileFacts({
    name: "Asha Rao",
    phone: "+91 98765 43210",
    office: {
      address: "42 MG Road",
      city: "Bengaluru",
      postalCode: "560001",
    },
  });
}

function buildSmokeToolResponse(
  toolUses: Array<{ name: string; input: Record<string, unknown> }>
): LlmCallResponse {
  const mapped: LlmToolUse[] = toolUses.map((tu) => ({
    id: randomUUID(),
    name: tu.name,
    input: tu.input,
  }));
  return {
    contentBlocks: mapped.map((tu) => ({
      type: "tool_use",
      id: tu.id,
      name: tu.name,
      input: tu.input,
    })),
    toolUses: mapped,
    text: "",
    stopReason: "tool_use",
    usage: {
      inputTokens: 150,
      outputTokens: 40,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
    },
    durationMs: 1,
    model: "smoke-scripted",
  };
}

function extractLatestLookFromReq(req: LlmCallRequest): {
  toolCallId: string;
  url: string;
  text: string;
} | null {
  const toolNames = new Map<string, string>();
  let latest: { toolCallId: string; url: string; text: string } | null = null;
  for (const msg of req.messages) {
    for (const block of msg.content) {
      if (block.type === "tool_use") {
        toolNames.set(block.id, block.name);
      } else if (block.type === "tool_result" && !block.isError) {
        if (toolNames.get(block.toolUseId) === "look") {
          const text =
            typeof block.content === "string"
              ? block.content
              : block.content
                  .filter((c) => c.type === "text")
                  .map((c) => c.text)
                  .join("\n");
          const urlMatch = text.match(/^URL:\s*(.+)$/m);
          latest = {
            toolCallId: block.toolUseId,
            url: urlMatch ? urlMatch[1].trim() : "",
            text,
          };
        }
      }
    }
  }
  return latest;
}

function extractOwnerFactsFromReq(req: LlmCallRequest): Record<string, string> {
  const facts: Record<string, string> = {};
  const block = req.systemBlocks[1]?.text ?? "";
  for (const line of block.split(/\r?\n/)) {
    const m = line.match(/^- ([^:]+):\s*(.+)$/);
    if (m) facts[m[1].trim()] = m[2].trim();
  }
  return facts;
}

/**
 * Default fast automated smoke check against the real local Willow & Co. Express
 * server using `HttpShopEngine`, `FakeStore`, `AuthServiceImpl` (Argon2id + TOTP),
 * `DeterministicGate`, and `TaskRunner`.
 */
export async function runAutomatedSmoke(): Promise<{
  status: string;
  turns: number;
  ms: number;
  summary: string;
  orderNumber: string;
}> {
  const shopCurrency = process.env.SHOP_CURRENCY?.trim() || "₹";
  const shop = await startShop(0, shopCurrency);
  const store = new FakeStore();
  const encryptionKey = randomBytes(32).toString("hex");
  const auth = new AuthServiceImpl({ store, encryptionKey });
  const smokePasscode = `smoke-${randomBytes(8).toString("hex")}`;
  await auth.setPasscode(smokePasscode);
  const totp = await auth.setupTotp("owner", "WillowSmoke");

  const persona = new PersonaManager(store);
  await seedOwnerProfile(persona);

  const engine = new HttpShopEngine(shop.url);
  const gate = new DeterministicGate({ shopUrl: shop.url });
  const signatureBuilder = new DefaultSignatureBuilder();
  const retriever = new TwoStageRetriever(store);
  const skills = new SkillManager(store);

  const llm = new FakeLlm();
  const origCall = llm.call.bind(llm);
  let turnGuard = 0;
  llm.call = async (req: LlmCallRequest) => {
    turnGuard += 1;
    if (turnGuard > 15) {
      throw new Error("Smoke script exceeded maximum expected turns");
    }
    const look = extractLatestLookFromReq(req);
    const facts = extractOwnerFactsFromReq(req);

    let toolUses: Array<{ name: string; input: Record<string, unknown> }>;
    if (!look) {
      toolUses = [
        {
          name: "note",
          input: {
            kind: "criteria",
            text: "Order Grade-A English Willow Bat (Short Handle (SH)) shipped to office and verify order number",
          },
        },
        { name: "navigate", input: { url: `${shop.url}/` } },
        { name: "look", input: {} },
      ];
    } else if (look.url.endsWith("/")) {
      toolUses = [
        {
          name: "act",
          input: {
            steps: [{ action: "click", role: "link", name: "Grade-A English Willow Bat" }],
          },
        },
        { name: "look", input: {} },
      ];
    } else if (look.url.includes("/product/")) {
      toolUses = [
        {
          name: "act",
          input: {
            steps: [
              { action: "select", role: "select", name: "Size", value: "Short Handle (SH)" },
              { action: "click", role: "button", name: "Add to cart" },
            ],
          },
        },
        { name: "look", input: {} },
      ];
    } else if (look.url.includes("/cart")) {
      toolUses = [
        {
          name: "act",
          input: { steps: [{ action: "click", role: "link", name: "Checkout" }] },
        },
        { name: "look", input: {} },
      ];
    } else if (look.url.includes("/checkout")) {
      toolUses = [
        {
          name: "act",
          input: {
            steps: [
              { action: "fill", role: "textbox", name: "Full name", value: facts["name"] ?? "Asha Rao" },
              { action: "fill", role: "textbox", name: "Address", value: facts["office.address"] ?? "42 MG Road" },
              { action: "fill", role: "textbox", name: "City", value: facts["office.city"] ?? "Bengaluru" },
              { action: "fill", role: "textbox", name: "Postal code", value: facts["office.postalCode"] ?? "560001" },
              { action: "fill", role: "textbox", name: "Phone", value: facts["phone"] ?? "+91 98765 43210" },
              { action: "click", role: "button", name: "Continue to payment" },
            ],
          },
        },
        { name: "look", input: {} },
      ];
    } else if (look.url.includes("/pay")) {
      toolUses = [
        {
          name: "act",
          input: { steps: [{ action: "click", role: "button", name: `Pay ${shopCurrency}18,500` }] },
        },
        { name: "look", input: {} },
      ];
    } else if (look.url.includes("/done")) {
      const orderMatch = look.text.match(/WC-\d+/);
      const orderNo = orderMatch ? orderMatch[0] : "Order confirmed";
      toolUses = [
        {
          name: "finish",
          input: {
            status: "done",
            summary: `Purchased Grade-A English Willow Bat (Short Handle) to 42 MG Road; Order ${orderNo}.`,
            evidence: [
              {
                criterion:
                  "Order Grade-A English Willow Bat (Short Handle (SH)) shipped to office and verify order number",
                toolCallId: look.toolCallId,
                quote: orderNo,
              },
            ],
          },
        },
      ];
    } else if (look.url === "about:blank") {
      throw new Error(
        `Smoke navigation to ${shop.url} did not advance from about:blank`
      );
    } else {
      toolUses = [{ name: "look", input: {} }];
    }

    llm.queueCall(buildSmokeToolResponse(toolUses));
    return origCall(req);
  };

  const origJson = llm.completeJson.bind(llm);
  llm.completeJson = async <T>(req: Parameters<FakeLlm["completeJson"]>[0]) => {
    llm.queueJsonData({
      verdict: "met",
      reason: "Order confirmation WC- number verified in final /done page snapshot.",
    });
    return origJson<T>(req);
  };

  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl: shop.url,
    allowRealWeb: false,
    gate,
    auth,
    detectVerificationGate,
    signatureBuilder,
    retriever,
    persona,
    skills,
  });

  let approvedCount = 0;
  runner.onEvent((ev) => {
    if (ev.type === "approval-requested") {
      void runner.submitApprovalDecision({
        approvalId: ev.approvalId,
        decision: "approve",
        passcode: smokePasscode,
        secondFactorCode: generateTotpCode(totp.secretBase32),
      });
    } else if (ev.type === "approval-resolved" && ev.status === "approved") {
      approvedCount += 1;
    }
  });

  const startedAt = Date.now();
  try {
    await engine.start();
    const res = await runner.submitMessage({
      channel: "terminal",
      externalId: `smoke-${randomUUID()}`,
      text: DEFAULT_SMOKE_GOAL,
    });
    if (!("taskId" in res)) {
      throw new Error(`Smoke task did not start: ${JSON.stringify(res)}`);
    }
    await runner.waitForIdle();
    const elapsedMs = Date.now() - startedAt;
    const task = await store.tasks.get(res.taskId);
    if (!task) throw new Error("Smoke task missing from store");

    const orderMatch = (task.summary ?? "").match(/WC-\d+/);
    if (task.status !== "done") {
      throw new Error(`Expected smoke task status "done", got "${task.status}": ${task.summary}`);
    }
    if (approvedCount < 1) {
      throw new Error(`Expected at least 1 full approval execution, got ${approvedCount}`);
    }
    if (!orderMatch) {
      throw new Error(`Expected WC- order number in summary, got: ${task.summary}`);
    }
    if (elapsedMs >= 5000) {
      throw new Error(`Automated smoke exceeded 5s budget (${elapsedMs}ms)`);
    }

    return {
      status: task.status,
      turns: task.turnCount,
      ms: elapsedMs,
      summary: task.summary ?? "",
      orderNumber: orderMatch[0],
    };
  } finally {
    await engine.stop();
    await shop.close();
  }
}

async function runAiSmoke(): Promise<void> {
  loadDotEnvIfPresent(path.resolve(process.cwd(), ".env"));
  loadDotEnvIfPresent(path.join(APP_ROOT, ".env"));

  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY must be set to run smoke --ai");
  }

  const plannerModel = process.env.PLANNER_MODEL?.trim() || "claude-opus-5-5";
  const shopCurrency = process.env.SHOP_CURRENCY?.trim() || "₹";
  const chromePath = process.env.CHROME_PATH?.trim() || DEFAULT_CHROME_PATH;
  const profileDir = path.resolve(APP_ROOT, process.env.PROFILE_DIR?.trim() || ".profile");
  const screenshotDir = path.resolve(APP_ROOT, process.env.SCREENSHOT_DIR?.trim() || "screenshots");
  const databaseUrl = process.env.DATABASE_URL?.trim();

  // The smoke run is the owner's task, on the superuser connection.
  const stores = databaseUrl ? createPgStores({ connectionString: databaseUrl, appRole: false }) : null;
  const store: Store = stores ? stores.forUser(await ownerUserId(stores.allPool)) : new FakeStore();
  const encryptionKey =
    process.env.AUTH_ENCRYPTION_KEY?.trim() || randomBytes(32).toString("hex");
  const auth = new AuthServiceImpl({ store, encryptionKey });

  let ephemeralPasscode: string | null = null;
  let ephemeralTotpSecret: string | null = null;
  const existingSecrets = await store.authSecrets.get();
  if (!existingSecrets?.passcodeHash || !existingSecrets?.totpEncryptedSecret) {
    ephemeralPasscode = `smoke-${randomBytes(8).toString("hex")}`;
    await auth.setPasscode(ephemeralPasscode);
    const totp = await auth.setupTotp("owner", "WillowSmokeAI");
    ephemeralTotpSecret = totp.secretBase32;
  }

  const persona = new PersonaManager(store);
  await seedOwnerProfile(persona);

  const shop = await startShop(0, shopCurrency);
  const engine = new AgentBrowserEngine({
    allowedOrigin: shop.url,
    chromePath,
    profileDir,
    session: "app-smoke-ai",
  });
  const llm = new AnthropicLlm({ apiKey, model: plannerModel });
  const gate = new DeterministicGate({ shopUrl: shop.url });
  const signatureBuilder = new DefaultSignatureBuilder();
  const retriever = new TwoStageRetriever(store);
  const skills = new SkillManager(store);

  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl: shop.url,
    allowRealWeb: false,
    gate,
    auth,
    detectVerificationGate,
    screenshotDir,
    signatureBuilder,
    retriever,
    persona,
    skills,
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const askLine = (prompt: string) =>
    new Promise<string>((resolve) => rl.question(prompt, resolve));

  runner.onEvent((ev) => {
    if (ev.type === "ai-call" || ev.type === "step" || ev.type === "task-finished") {
      console.log(JSON.stringify(ev));
    }
    if (ev.type === "approval-requested") {
      void (async () => {
        if (ephemeralPasscode && ephemeralTotpSecret) {
          const ans = await askLine(`${ev.summary} [y/n]: `);
          const approve = ans.trim().toLowerCase().startsWith("y");
          await runner.submitApprovalDecision({
            approvalId: ev.approvalId,
            decision: approve ? "approve" : "deny",
            ...(approve
              ? {
                  passcode: ephemeralPasscode,
                  secondFactorCode: generateTotpCode(ephemeralTotpSecret),
                }
              : {}),
          });
          return;
        }
        const ans = await askLine(`${ev.summary} [y/n]: `);
        if (!ans.trim().toLowerCase().startsWith("y")) {
          await runner.submitApprovalDecision({
            approvalId: ev.approvalId,
            decision: "deny",
          });
          return;
        }
        const passcode = await askLine("Enter passcode: ");
        const totpCode = await askLine("Enter 6-digit TOTP code: ");
        await runner.submitApprovalDecision({
          approvalId: ev.approvalId,
          decision: "approve",
          passcode: passcode.trim(),
          secondFactorCode: totpCode.trim(),
        });
      })();
    } else if (ev.type === "question-asked") {
      void (async () => {
        const ans = await askLine(`Question: ${ev.question}\nAnswer: `);
        await runner.answerQuestion(ev.taskId, ans.trim());
      })();
    }
  });

  const startedAt = Date.now();
  try {
    await engine.start();
    const res = await runner.startTask(DEFAULT_SMOKE_GOAL, "terminal");
    if (!res.ok) {
      throw new Error(`Failed to start AI smoke task: ${res.reason}`);
    }
    await runner.waitForIdle();
    const elapsedMs = Date.now() - startedAt;
    const task = await store.tasks.get(res.taskId);
    console.log(
      `AI Smoke Result: status=${task?.status ?? "unknown"} turns=${task?.turnCount ?? 0} ms=${elapsedMs} summary=${task?.summary ?? ""}`
    );
  } finally {
    rl.close();
    await engine.stop();
    await shop.close();
    await (stores ? stores.close() : store.close?.());
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--ai")) {
    await runAiSmoke();
    return;
  }
  const result = await runAutomatedSmoke();
  console.log(
    `Smoke passed: status=${result.status} turns=${result.turns} ms=${result.ms} order=${result.orderNumber}`
  );
  console.log(`Summary: ${result.summary}`);
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err: unknown) => {
    console.error("Smoke failed:", err);
    process.exitCode = 1;
  });
}
