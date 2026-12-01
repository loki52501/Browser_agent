import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PageElement, Snapshot, Step, StepOutcome } from "../types";
import type { Engine } from "./Engine";
import { parseSnapshot, resolveStep } from "./snapshotParser";

export type Exec = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_PAGE_TEXT_CHARS = 1800;

let cachedBinary: string | undefined;

function resolveAgentBrowserBinary(): string {
  if (cachedBinary) return cachedBinary;

  if (process.platform === "win32") {
    const raw = execFileSync("where.exe", ["agent-browser"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const candidates = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    for (const candidate of candidates) {
      if (candidate.toLowerCase().endsWith(".exe") && fs.existsSync(candidate)) {
        cachedBinary = candidate;
        return cachedBinary;
      }
    }

    for (const candidate of candidates) {
      if (/\.(cmd|bat)$/i.test(candidate) && fs.existsSync(candidate)) {
        const dir = path.dirname(candidate);
        const content = fs.readFileSync(candidate, "utf8");
        const exeMatch = /"([^"\r\n]+\.exe)"|([^\s"\r\n]+\.exe)/i.exec(content);
        if (exeMatch) {
          const target = (exeMatch[1] ?? exeMatch[2]).replace(/%~dp0\\?/gi, `${dir}${path.sep}`);
          const resolved = path.resolve(target);
          if (fs.existsSync(resolved)) {
            cachedBinary = resolved;
            return cachedBinary;
          }
        }

        const fallbackNames = [`agent-browser-win32-${process.arch}.exe`, "agent-browser-win32-x64.exe"];
        for (const name of fallbackNames) {
          const fallback = path.join(dir, "node_modules", "agent-browser", "bin", name);
          if (fs.existsSync(fallback)) {
            cachedBinary = fallback;
            return cachedBinary;
          }
        }
      }
    }

    for (const candidate of candidates) {
      const dir = path.dirname(candidate);
      const fallback = path.join(dir, "node_modules", "agent-browser", "bin", "agent-browser-win32-x64.exe");
      if (fs.existsSync(fallback)) {
        cachedBinary = fallback;
        return cachedBinary;
      }
    }

    throw new Error("Could not locate native agent-browser executable on Windows");
  }

  const raw = execFileSync("which", ["agent-browser"], { encoding: "utf8" });
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) {
    throw new Error("Could not locate agent-browser executable on PATH");
  }
  cachedBinary = first;
  return cachedBinary;
}

function defaultExec(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = resolveAgentBrowserBinary();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`agent-browser timed out after ${DEFAULT_TIMEOUT_MS}ms`));
    }, DEFAULT_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export function buildCommand(step: Step, ref = ""): string[] {
  switch (step.action) {
    case "click":
      return step.role === "checkbox" ? ["check", ref] : ["click", ref];
    case "fill":
      return ["fill", ref, step.value];
    case "select":
      return ["select", ref, step.value, "--by", "label"];
    case "navigate":
      return ["open", step.url];
    case "press":
      return ["press", "--", step.key];
    case "scroll":
      return ["scroll", step.direction, "1000"];
    case "back":
      return ["back"];
    case "wait": {
      const clamped = Math.min(5000, Math.max(200, Math.round(step.ms)));
      return ["wait", String(clamped)];
    }
  }
}

function formatBatchToken(token: string): string {
  if (token.length === 0 || /[\s"'\\]/.test(token)) {
    return `"${token.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return token;
}

function formatBatchCommand(tokens: string[]): string {
  return tokens.map(formatBatchToken).join(" ");
}

function unwrapTextOutput(raw: string, field?: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        success?: boolean;
        data?: unknown;
      };
      if (parsed && typeof parsed === "object" && "data" in parsed) {
        if (typeof parsed.data === "string") return parsed.data.trim();
        if (parsed.data && typeof parsed.data === "object") {
          const dataObj = parsed.data as Record<string, unknown>;
          if (field && typeof dataObj[field] === "string") {
            return (dataObj[field] as string).trim();
          }
          if (typeof dataObj.text === "string") {
            return dataObj.text.trim();
          }
        }
      }
    } catch {
      // Fall through to plain text.
    }
  }
  return trimmed;
}

interface BatchEntry {
  success?: boolean;
  ok?: boolean;
  error?: string;
  result?: {
    success?: boolean;
    ok?: boolean;
    error?: string;
  };
}

function parseBatchResults(stdout: string): BatchEntry[] | null {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) return parsed as BatchEntry[];
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.data)) return obj.data as BatchEntry[];
      if (obj.data && typeof obj.data === "object") {
        const dataObj = obj.data as Record<string, unknown>;
        if (Array.isArray(dataObj.results)) return dataObj.results as BatchEntry[];
      }
      if (Array.isArray(obj.results)) return obj.results as BatchEntry[];
    }
  } catch {
    return null;
  }
  return null;
}

function isDomStep(step: Step): step is Extract<Step, { action: "click" | "fill" | "select" }> {
  return step.action === "click" || step.action === "fill" || step.action === "select";
}

export class AgentBrowserEngine implements Engine {
  private readonly allowedOrigin: string | null;
  private readonly chromePath: string;
  private readonly profileDir: string;
  private readonly session: string;
  private readonly exec: Exec;

  constructor(opts: {
    allowedOrigin: string;
    chromePath: string;
    profileDir: string;
    session: string;
    exec?: Exec;
  }) {
    this.allowedOrigin = opts.allowedOrigin === "*" ? null : new URL(opts.allowedOrigin).origin;
    this.chromePath = opts.chromePath;
    this.profileDir = opts.profileDir;
    this.session = opts.session;
    this.exec = opts.exec ?? defaultExec;
  }

  private assertUrlAllowed(url: string): void {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Refused to open invalid URL (origin check failed): ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Refused to open non-http(s) URL (origin check failed): ${url}`);
    }
    if (this.allowedOrigin !== null && parsed.origin !== this.allowedOrigin) {
      throw new Error(`Refused to open URL outside allowed origin (${this.allowedOrigin}): ${url}`);
    }
  }

  private baseArgs(): string[] {
    return [
      "--session",
      this.session,
      "--profile",
      this.profileDir,
      "--executable-path",
      this.chromePath,
      "--headed",
    ];
  }

  private async run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return this.exec([...this.baseArgs(), ...args]);
  }

  private async snapshotElements(): Promise<PageElement[]> {
    const res = await this.run(["snapshot", "-i"]);
    if (res.code !== 0) {
      throw new Error(`agent-browser snapshot failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return parseSnapshot(unwrapTextOutput(res.stdout, "snapshot"));
  }

  private async readPageText(): Promise<string | undefined> {
    if (this.allowedOrigin !== null) return undefined;
    try {
      const res = await this.run(["get", "text", "body"]);
      if (res.code !== 0) return undefined;
      const text = unwrapTextOutput(res.stdout, "text")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (!text) return undefined;
      return text.slice(0, MAX_PAGE_TEXT_CHARS);
    } catch {
      return undefined;
    }
  }

  async start(): Promise<void> {
    fs.mkdirSync(this.profileDir, { recursive: true });
  }

  async stop(): Promise<void> {
    try {
      await this.run(["close"]);
    } catch {
      // Ignore if already closed.
    }
  }

  async open(url: string): Promise<void> {
    this.assertUrlAllowed(url);
    const res = await this.run(["open", url]);
    if (res.code !== 0) {
      throw new Error(`agent-browser open failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async url(): Promise<string> {
    const res = await this.run(["get", "url"]);
    if (res.code !== 0) {
      throw new Error(`agent-browser get url failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return unwrapTextOutput(res.stdout, "url");
  }

  async snapshot(): Promise<Snapshot> {
    const elements = await this.snapshotElements();
    const url = await this.url();
    const titleRes = await this.run(["get", "title"]);
    if (titleRes.code !== 0) {
      throw new Error(`agent-browser get title failed (${titleRes.code}): ${titleRes.stderr.trim() || titleRes.stdout.trim()}`);
    }
    const title = unwrapTextOutput(titleRes.stdout, "title");
    const pageText = await this.readPageText();
    let screenshotBase64: string | undefined;
    if (this.allowedOrigin === null) {
      try {
        const buf = await this.screenshotBuffer();
        if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
          screenshotBase64 = buf.toString("base64");
        }
      } catch {
        // Non-fatal if screenshot capture fails.
      }
    }
    return {
      url,
      title,
      elements,
      ...(pageText ? { pageText } : {}),
      ...(screenshotBase64 ? { screenshotBase64 } : {}),
    };
  }

  async act(steps: Step[]): Promise<StepOutcome[]> {
    if (steps.length === 0) return [];

    const startResolve = Date.now();
    const needsSnapshot = steps.some(isDomStep);
    const elements = needsSnapshot ? await this.snapshotElements() : [];
    const commands: string[] = [];
    const resolvedRefs: (string | null)[] = [];

    for (const step of steps) {
      if (step.action === "navigate") {
        try {
          this.assertUrlAllowed(step.url);
        } catch (err) {
          return [
            {
              step,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              ms: Date.now() - startResolve,
            },
          ];
        }
        commands.push(formatBatchCommand(buildCommand(step)));
        resolvedRefs.push(null);
        continue;
      }

      if (isDomStep(step)) {
        const resolved = resolveStep(elements, step);
        if ("error" in resolved) {
          return [
            {
              step,
              ok: false,
              error: resolved.error,
              ms: Date.now() - startResolve,
            },
          ];
        }
        commands.push(formatBatchCommand(buildCommand(step, resolved.ref)));
        resolvedRefs.push(resolved.ref);
      } else {
        commands.push(formatBatchCommand(buildCommand(step)));
        resolvedRefs.push(null);
      }
    }

    const startBatch = Date.now();
    let res = await this.run(["batch", "--bail", "--json", ...commands]);
    if (
      this.allowedOrigin === null &&
      steps.length === 1 &&
      resolvedRefs[0] &&
      /outside the viewport|not visible/i.test(`${res.stdout}\n${res.stderr}`)
    ) {
      await this.run(["scrollintoview", resolvedRefs[0]]);
      res = await this.run(["batch", "--bail", "--json", ...commands]);
    }
    const totalMs = Date.now() - startBatch;
    const perStepMs = Math.max(0, Math.round(totalMs / steps.length));

    const entries = parseBatchResults(res.stdout);
    if (entries === null) {
      const errMsg = res.stderr.trim() || res.stdout.trim() || `batch failed with exit code ${res.code}`;
      return steps.map((step, i) => ({
        step,
        ok: false,
        error: i === 0 ? errMsg : "skipped after earlier failure",
        ms: i === 0 ? totalMs : 0,
      }));
    }

    if (entries.length === 0 && res.code === 0) {
      return steps.map((step) => ({ step, ok: true, ms: perStepMs }));
    }

    const outcomes: StepOutcome[] = [];
    let bailed = false;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (bailed) {
        outcomes.push({
          step,
          ok: false,
          error: "skipped after earlier failure",
          ms: 0,
        });
        continue;
      }

      const entry = entries[i];
      if (!entry) {
        bailed = true;
        outcomes.push({
          step,
          ok: false,
          error: res.stderr.trim() || `batch exited with code ${res.code}`,
          ms: perStepMs,
        });
        continue;
      }

      const payload = entry.result && typeof entry.result === "object" ? entry.result : entry;
      const ok =
        payload.success === true ||
        (payload.success === undefined && payload.ok !== false && !payload.error);

      if (ok) {
        outcomes.push({ step, ok: true, ms: perStepMs });
      } else {
        bailed = true;
        const errMsg =
          (typeof payload.error === "string" && payload.error) ||
          (typeof entry.error === "string" && entry.error) ||
          `step ${i} failed`;
        outcomes.push({ step, ok: false, error: errMsg, ms: perStepMs });
      }
    }

    return outcomes;
  }

  async screenshot(filePath: string): Promise<void> {
    const res = await this.run(["screenshot", filePath]);
    if (res.code !== 0) {
      throw new Error(`agent-browser screenshot failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async screenshotBuffer(): Promise<Buffer> {
    const filePath = path.join(os.tmpdir(), `agentic-portal-${randomUUID()}.png`);
    try {
      await this.screenshot(filePath);
      return fs.readFileSync(filePath);
    } finally {
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  async viewport(): Promise<{ width: number; height: number }> {
    try {
      const res = await this.run([
        "eval",
        "JSON.stringify({width: window.innerWidth || 1280, height: window.innerHeight || 720})",
      ]);
      if (res.code === 0) {
        const raw = unwrapTextOutput(res.stdout);
        const unwrapped = raw.startsWith('"') ? JSON.parse(raw) : raw;
        const parsed = typeof unwrapped === "string" ? JSON.parse(unwrapped) : unwrapped;
        if (
          parsed &&
          typeof parsed.width === "number" &&
          typeof parsed.height === "number" &&
          parsed.width > 0 &&
          parsed.height > 0
        ) {
          return { width: parsed.width, height: parsed.height };
        }
      }
    } catch {
      // Fallback below.
    }
    return { width: 1280, height: 720 };
  }

  async mouseClick(x: number, y: number): Promise<void> {
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const res = await this.run([
      "batch",
      "--bail",
      "--json",
      `mouse move ${rx} ${ry}`,
      "mouse down left",
      "mouse up left",
    ]);
    if (res.code !== 0) {
      throw new Error(`mouseClick failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async mouseWheel(deltaY: number): Promise<void> {
    const dy = Math.round(deltaY);
    const res = await this.run(["mouse", "wheel", String(dy)]);
    if (res.code !== 0) {
      throw new Error(`mouseWheel failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async insertText(text: string): Promise<void> {
    // Passed directly via argv array; never logged.
    const res = await this.run(["keyboard", "inserttext", "--", text]);
    if (res.code !== 0) {
      throw new Error(`insertText failed (${res.code})`);
    }
  }

  async pressKey(key: string): Promise<void> {
    const res = await this.run(["press", "--", key]);
    if (res.code !== 0) {
      throw new Error(`pressKey failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async reload(): Promise<void> {
    await this.run(["reload"]);
  }

  async goBack(): Promise<void> {
    await this.run(["back"]);
  }
}
