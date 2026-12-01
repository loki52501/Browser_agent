import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { PageElement, Snapshot, Step, StepOutcome } from "../types";
import type { Engine } from "./Engine";
import { parseSnapshot, resolveStep } from "./snapshotParser";

export type Exec = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const DEFAULT_TIMEOUT_MS = 20_000;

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

export function buildCommand(step: Step, ref: string): string[] {
  switch (step.action) {
    case "click":
      return ["click", ref];
    case "fill":
      return ["fill", ref, step.value];
    case "select":
      return ["select", ref, step.value, "--by", "label"];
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

export class AgentBrowserEngine implements Engine {
  private readonly allowedOrigin: string;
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
    this.allowedOrigin = new URL(opts.allowedOrigin).origin;
    this.chromePath = opts.chromePath;
    this.profileDir = opts.profileDir;
    this.session = opts.session;
    this.exec = opts.exec ?? defaultExec;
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
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Refused to open invalid URL (origin check failed): ${url}`);
    }
    if (parsed.origin !== this.allowedOrigin) {
      throw new Error(`Refused to open URL outside allowed origin (${this.allowedOrigin}): ${url}`);
    }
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
    return { url, title, elements };
  }

  async act(steps: Step[]): Promise<StepOutcome[]> {
    if (steps.length === 0) return [];

    const startResolve = Date.now();
    const elements = await this.snapshotElements();
    const commands: string[] = [];

    for (const step of steps) {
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
    }

    const startBatch = Date.now();
    const res = await this.run(["batch", "--bail", "--json", ...commands]);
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
}
