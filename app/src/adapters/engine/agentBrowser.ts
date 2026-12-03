import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { PageFacts, ScreenshotReason, Snapshot, Step, StepOutcome, TargetFacts } from "../../model/types";
import type { Engine, ProbeOptions, ProbeResult, SnapshotOptions } from "./Engine";
import { filterElementsByQuery, redactSnapshot } from "./redaction";
import { PAGE_FACTS_PROBE, buildTargetProbe, buildViewProbe } from "./probes";
import {
  ViewFactsSchema,
  composePageText,
  decideAutoScreenshot,
  mergePopupElements,
  pngSize,
  type ViewFacts,
} from "./pageView";
import { parseSnapshot, resolveStep, type ParsedPageElement } from "./snapshotParser";

export type Exec = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface AgentBrowserEngineOptions {
  allowedOrigin: string;
  chromePath: string;
  profileDir: string;
  session: string;
  exec?: Exec;
}

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_PAGE_TEXT_CHARS = 1800;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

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

/**
 * Convert a single `Step` (with optional resolved `@eN` ref) into an `agent-browser` CLI argument vector.
 */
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

/**
 * How long the latest `snapshot -i` may be reused by describeTarget() and act().
 * Reuse also needs the same URL and no action since (every action clears the
 * cache), so this only caps how long a quiet page may change on its own. It
 * spans a model turn: the probe and the click then resolve against the snapshot
 * the model chose from. Facts are still read live at the element's box.
 */
const PROBE_CACHE_MAX_AGE_MS = 60_000;
const MAX_PROBE_DETAIL_CHARS = 200;

/**
 * One FIFO command chain per agent-browser session, shared by every engine in
 * this process: one browser session takes one command at a time.
 */
const sessionQueues = new Map<string, Promise<void>>();

function clipDetail(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > MAX_PROBE_DETAIL_CHARS ? `${t.slice(0, MAX_PROBE_DETAIL_CHARS)}...` : t;
}

function cliError(res: { code: number; stdout: string; stderr: string }): string {
  return clipDetail(res.stderr.trim() || res.stdout.trim() || `exit code ${res.code}`);
}

function probeFail<T>(reason: string, detail?: string): ProbeResult<T> {
  return detail ? { value: null, reason, detail: clipDetail(detail) } : { value: null, reason };
}

const TargetFactsSchema = z.object({
  kind: z.enum(["link", "get_submit", "post_submit", "script", "toggle", "option", "frame", "unknown"]),
  href: z.string().nullable(),
  formMethod: z.enum(["get", "post"]).nullable(),
  region: z.enum(["main", "header", "footer", "nav", "aside", "ad"]),
  matchedName: z.boolean(),
  containerText: z.string(),
});

const PageFactsSchema = z.object({
  moneyInPlay: z.boolean(),
  moneySignals: z.array(z.string()),
});

/** Parse the value `agent-browser eval` printed for a probe that returns JSON.stringify(...). */
function parseEvalJson(raw: string): unknown {
  let value: unknown = JSON.parse(raw.trim());
  if (typeof value === "string") value = JSON.parse(value);
  if (value && typeof value === "object" && "success" in value && "data" in value) {
    value = (value as { data: unknown }).data;
    if (typeof value === "string") value = JSON.parse(value);
  }
  return value;
}

function parseBox(raw: string): { x: number; y: number; width: number; height: number } | null {
  const num = (key: string): number | null => {
    const m = new RegExp("(?:^|[\\s{,\"'])" + key + "[\"']?\\s*[:=]\\s*(-?\\d+(?:\\.\\d+)?)").exec(raw);
    return m ? Number(m[1]) : null;
  };
  const x = num("x");
  const y = num("y");
  const width = num("width");
  const height = num("height");
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

/** Turns `eval` output into the probe's facts, or a reason code. */
function parseProbeOutput<T>(
  res: { code: number; stdout: string; stderr: string },
  schema: z.ZodType<T>,
): ProbeResult<T> {
  if (res.code !== 0) return probeFail("eval-failed", cliError(res));
  let raw: unknown;
  try {
    raw = parseEvalJson(res.stdout);
  } catch {
    return probeFail("unparsable", res.stdout);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return probeFail("schema", issue ? `${issue.path.join(".")}: ${issue.message}` : undefined);
  }
  return { value: parsed.data };
}

function isDomStep(step: Step): step is Extract<Step, { action: "click" | "fill" | "select" }> {
  return step.action === "click" || step.action === "fill" || step.action === "select";
}

/**
 * Browser engine adapter backed by the native `agent-browser` CLI with
 * origin enforcement, query-filtered snapshots, and sensitive-field redaction.
 */
export class AgentBrowserEngine implements Engine {
  private readonly allowedOrigin: string | null;
  private readonly chromePath: string;
  private readonly profileDir: string;
  private readonly session: string;
  private readonly exec: Exec;
  /**
   * Elements from the latest `snapshot -i` (taken by snapshot() or describeTarget()),
   * reused by describeTarget() and the next act() on the same page within 60 s.
   */
  private probeCache: { url: string; elements: ParsedPageElement[]; at: number } | null = null;
  /** Bumped on every clear so a snapshot or probe still running after the page was acted on cannot refill the cache. */
  private probeGeneration = 0;

  private clearProbeCache(): void {
    this.probeGeneration++;
    this.probeCache = null;
  }

  constructor(opts: AgentBrowserEngineOptions) {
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
    const args = ["--session", this.session, "--profile", this.profileDir];
    if (this.chromePath) {
      args.push("--executable-path", this.chromePath);
    }
    args.push("--headed");
    return args;
  }

  /** Runs one CLI command, queued behind any earlier command for the same session. */
  private run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const key = this.session;
    const previous = sessionQueues.get(key) ?? Promise.resolve();
    const result = previous.then(() => this.exec([...this.baseArgs(), ...args]));
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    sessionQueues.set(key, tail);
    void tail.then(() => {
      if (sessionQueues.get(key) === tail) sessionQueues.delete(key);
    });
    return result;
  }

  private async snapshotElements(): Promise<ParsedPageElement[]> {
    const res = await this.run(["snapshot", "-i"]);
    if (res.code !== 0) {
      throw new Error(`agent-browser snapshot failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    return parseSnapshot(unwrapTextOutput(res.stdout, "snapshot"));
  }

  private async readPageText(): Promise<string | undefined> {
    try {
      const res = await this.run(["get", "text", "body"]);
      if (res.code !== 0) return undefined;
      const text = unwrapTextOutput(res.stdout, "text")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      return text || undefined;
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
    this.clearProbeCache();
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

  /** Elements inside one open pop-up; a failed scoped snapshot gives an empty list. */
  private async popupElements(marker: string): Promise<ParsedPageElement[]> {
    try {
      const res = await this.run(["snapshot", "-i", "-s", marker]);
      if (res.code !== 0) return [];
      return parseSnapshot(unwrapTextOutput(res.stdout, "snapshot"));
    } catch {
      return [];
    }
  }

  /** Takes one screenshot (to `screenshotPath` when given) and returns its bytes, or null on failure. */
  private async captureScreenshot(screenshotPath?: string): Promise<{ buf: Buffer; path?: string } | null> {
    try {
      if (screenshotPath) {
        await this.screenshot(screenshotPath);
        return { buf: fs.readFileSync(screenshotPath), path: screenshotPath };
      }
      return { buf: await this.screenshotBuffer() };
    } catch {
      return null;
    }
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    this.clearProbeCache();
    const generation = this.probeGeneration;
    // Open pop-ups first; a failed probe leaves today's snapshot.
    const view = (await this.probeView()).value;
    const popups = view?.popups ?? [];
    const popupLists: ParsedPageElement[][] = [];
    for (const p of popups) popupLists.push(await this.popupElements(p.marker));
    // The full snapshot last, so its refs are the newest.
    const pageElements = await this.snapshotElements();
    const rawElements = mergePopupElements(
      popupLists,
      pageElements,
      popups.map((p) => p.closeName),
    );
    const url = await this.url();
    // The newest refs: describeTarget() and act() may reuse them on this page until something acts.
    if (generation === this.probeGeneration) {
      this.probeCache = { url, elements: rawElements, at: Date.now() };
    }
    const titleRes = await this.run(["get", "title"]);
    if (titleRes.code !== 0) {
      throw new Error(
        `agent-browser get title failed (${titleRes.code}): ${titleRes.stderr.trim() || titleRes.stdout.trim()}`,
      );
    }
    const title = unwrapTextOutput(titleRes.stdout, "title");
    const rawPageText = await this.readPageText();

    const redacted = redactSnapshot({
      url,
      title,
      elements: rawElements,
      ...(rawPageText !== undefined ? { pageText: rawPageText } : {}),
    });
    // Pop-up text is redacted on its own, so the body is redacted whole before it is cut (as today).
    let hasSensitiveValue = redacted.hasSensitiveValue;
    const redactedFields = [...redacted.redactedFields];
    const safePopups = popups.map((p) => {
      const r = redactSnapshot({ url, title, elements: [], pageText: p.text });
      if (r.hasSensitiveValue) hasSensitiveValue = true;
      for (const f of r.redactedFields) {
        if (!redactedFields.some((g) => g.toLowerCase() === f.toLowerCase())) redactedFields.push(f);
      }
      return { ...p, text: r.pageText ?? "" };
    });

    const body = redacted.pageText !== undefined && redacted.pageText.length > 0 ? redacted.pageText : undefined;
    const pageText = composePageText(safePopups, body, MAX_PAGE_TEXT_CHARS);

    const elements = opts.query?.trim()
      ? filterElementsByQuery(redacted.elements, opts.query)
      : redacted.elements;

    const shared = {
      url: redacted.url,
      title: redacted.title,
      elements,
      ...(pageText !== undefined ? { pageText } : {}),
      ...(popups.length > 0
        ? {
            popups: popups.map(({ label, coverage, scrollable, closeName }) => ({
              label,
              coverage,
              scrollable,
              closeName,
            })),
          }
        : {}),
      ...(view ? { viewport: view.viewport } : {}),
      ...(hasSensitiveValue ? { hasSensitiveValue: true } : {}),
      ...(redactedFields.length > 0 ? { redactedFields } : {}),
    };

    if (opts.screenshot !== undefined) {
      const reasons: ScreenshotReason[] =
        opts.screenshot === "always"
          ? ["asked"]
          : opts.screenshot === "auto"
            ? decideAutoScreenshot(view, { lastClickCovered: opts.lastClickCovered })
            : [];
      // The sensitive-value rule wins over every mode.
      if (reasons.length === 0 || hasSensitiveValue) return shared;
      const shot = await this.captureScreenshot(opts.screenshotPath);
      if (!shot || shot.buf.length === 0) return shared;
      const size = pngSize(shot.buf);
      const fitsModel = shot.buf.length <= MAX_SCREENSHOT_BYTES;
      return {
        ...shared,
        ...(shot.path !== undefined ? { screenshotPath: shot.path } : {}),
        ...(fitsModel ? { screenshotBase64: shot.buf.toString("base64"), screenshotReasons: reasons } : {}),
        ...(fitsModel && size ? { screenshotSize: size } : {}),
        viewport: view?.viewport ?? (await this.viewport()),
      };
    }

    let screenshotPath: string | undefined;
    let screenshotBase64: string | undefined;
    const wantBase64 =
      opts.includeScreenshot === true ||
      (opts.includeScreenshot !== false && this.allowedOrigin === null);

    if (!hasSensitiveValue) {
      if (opts.screenshotPath) {
        try {
          await this.screenshot(opts.screenshotPath);
          screenshotPath = opts.screenshotPath;
          if (wantBase64 && fs.existsSync(opts.screenshotPath)) {
            const buf = fs.readFileSync(opts.screenshotPath);
            if (buf.length > 0 && buf.length <= MAX_SCREENSHOT_BYTES) {
              screenshotBase64 = buf.toString("base64");
            }
          }
        } catch {
          // Non-fatal if screenshot capture fails.
        }
      }

      if (wantBase64 && !screenshotBase64) {
        try {
          const buf = await this.screenshotBuffer();
          if (buf.length > 0 && buf.length <= MAX_SCREENSHOT_BYTES) {
            screenshotBase64 = buf.toString("base64");
          }
        } catch {
          // Non-fatal if screenshot capture fails.
        }
      }
    }

    return {
      ...shared,
      ...(screenshotPath !== undefined ? { screenshotPath } : {}),
      ...(screenshotBase64 !== undefined ? { screenshotBase64 } : {}),
    };
  }

  async act(steps: Step[]): Promise<StepOutcome[]> {
    if (steps.length === 0) return [];

    const startResolve = Date.now();
    const needsSnapshot = steps.some(isDomStep);
    const cached = this.probeCache;
    this.clearProbeCache();
    let elements: ParsedPageElement[] = [];
    if (needsSnapshot) {
      let reuse = false;
      if (cached && Date.now() - cached.at <= PROBE_CACHE_MAX_AGE_MS) {
        try {
          reuse = (await this.url()) === cached.url;
        } catch {
          reuse = false;
        }
      }
      elements = reuse && cached ? cached.elements : await this.snapshotElements();
    }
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
              status: "failed",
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
              status: "failed",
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
        status: "failed",
        error: i === 0 ? errMsg : "skipped after earlier failure",
        ms: i === 0 ? totalMs : 0,
      }));
    }

    if (entries.length === 0 && res.code === 0) {
      return steps.map((step) => ({ step, ok: true, status: "ok", ms: perStepMs }));
    }

    const outcomes: StepOutcome[] = [];
    let bailed = false;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (bailed) {
        outcomes.push({
          step,
          ok: false,
          status: "failed",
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
          status: "failed",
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
        outcomes.push({ step, ok: true, status: "ok", ms: perStepMs });
      } else {
        bailed = true;
        const errMsg =
          (typeof payload.error === "string" && payload.error) ||
          (typeof entry.error === "string" && entry.error) ||
          `step ${i} failed`;
        outcomes.push({ step, ok: false, status: "failed", error: errMsg, ms: perStepMs });
      }
    }

    return outcomes;
  }

  async describeTarget(step: Step): Promise<TargetFacts | null> {
    return (await this.probeTarget(step)).value;
  }

  async pageFacts(): Promise<PageFacts | null> {
    return (await this.probePage()).value;
  }

  /**
   * Facts about the element a click would hit, or the reason there are none.
   * Reuses the latest snapshot of this page if nothing acted since (cap 60 s); stops
   * ("aborted"/"stale") once the caller gives up or the page is acted on.
   */
  async probeTarget(step: Step, opts: ProbeOptions = {}): Promise<ProbeResult<TargetFacts>> {
    if (!isDomStep(step)) return probeFail("not-dom-step");
    let generation = this.probeGeneration;
    const stopped = (): ProbeResult<TargetFacts> | null => {
      if (opts.signal?.aborted) return probeFail("aborted");
      if (generation !== this.probeGeneration) return probeFail("stale");
      return null;
    };
    try {
      let stop = stopped();
      if (stop) return stop;
      let elements: ParsedPageElement[] | null = null;
      const cached = this.probeCache;
      if (cached && Date.now() - cached.at <= PROBE_CACHE_MAX_AGE_MS) {
        const urlRes = await this.run(["get", "url"]);
        if (urlRes.code !== 0) return probeFail("url-failed", cliError(urlRes));
        if ((stop = stopped())) return stop;
        if (unwrapTextOutput(urlRes.stdout, "url") === cached.url && this.probeCache === cached) {
          elements = cached.elements;
        }
      }
      if (!elements) {
        this.clearProbeCache();
        generation = this.probeGeneration;
        const snap = await this.run(["snapshot", "-i"]);
        if (snap.code !== 0) return probeFail("snapshot-failed", cliError(snap));
        if ((stop = stopped())) return stop;
        const fresh = parseSnapshot(unwrapTextOutput(snap.stdout, "snapshot"));
        const urlRes = await this.run(["get", "url"]);
        if (urlRes.code !== 0) return probeFail("url-failed", cliError(urlRes));
        if ((stop = stopped())) return stop;
        this.probeCache = { url: unwrapTextOutput(urlRes.stdout, "url"), elements: fresh, at: Date.now() };
        elements = fresh;
      }
      const resolved = resolveStep(elements, step);
      if ("error" in resolved) return probeFail("not-resolved", resolved.error);
      await this.run(["scrollintoview", resolved.ref]);
      if ((stop = stopped())) return stop;
      const boxRes = await this.run(["get", "box", resolved.ref]);
      if (boxRes.code !== 0) return probeFail("no-box", cliError(boxRes));
      const box = parseBox(boxRes.stdout);
      if (!box) return probeFail("no-box", `unreadable box: ${boxRes.stdout}`);
      if ((stop = stopped())) return stop;
      const cx = Math.round(box.x + box.width / 2);
      const cy = Math.round(box.y + box.height / 2);
      const probe = buildTargetProbe(cx, cy, step.name);
      const res = await this.run(["eval", "-b", Buffer.from(probe, "utf8").toString("base64")]);
      return parseProbeOutput(res, TargetFactsSchema);
    } catch (err) {
      return probeFail("exception", err instanceof Error ? err.message : String(err));
    }
  }

  /** Page-level payment facts, or the reason there are none. */
  async probePage(opts: ProbeOptions = {}): Promise<ProbeResult<PageFacts>> {
    try {
      if (opts.signal?.aborted) return probeFail("aborted");
      const res = await this.run(["eval", "-b", Buffer.from(PAGE_FACTS_PROBE, "utf8").toString("base64")]);
      return parseProbeOutput(res, PageFactsSchema);
    } catch (err) {
      return probeFail("exception", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Open pop-ups (topmost first) and visual signals, or the reason there are none.
   * Each call marks the pop-ups with a new token; `marker` is the full CSS selector.
   */
  async probeView(opts: ProbeOptions = {}): Promise<ProbeResult<ViewFacts>> {
    try {
      if (opts.signal?.aborted) return probeFail("aborted");
      const token = randomUUID().replace(/-/g, "").slice(0, 12);
      const probe = buildViewProbe(token);
      const res = await this.run(["eval", "-b", Buffer.from(probe, "utf8").toString("base64")]);
      return parseProbeOutput(res, ViewFactsSchema);
    } catch (err) {
      return probeFail("exception", err instanceof Error ? err.message : String(err));
    }
  }

  async screenshot(filePath: string): Promise<void> {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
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
    this.clearProbeCache();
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
    this.clearProbeCache();
    const dy = Math.round(deltaY);
    const res = await this.run(["mouse", "wheel", String(dy)]);
    if (res.code !== 0) {
      throw new Error(`mouseWheel failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async insertText(text: string): Promise<void> {
    this.clearProbeCache();
    // Passed directly via argv array; never logged.
    const res = await this.run(["keyboard", "inserttext", "--", text]);
    if (res.code !== 0) {
      throw new Error(`insertText failed (${res.code})`);
    }
  }

  async pressKey(key: string): Promise<void> {
    this.clearProbeCache();
    const res = await this.run(["press", "--", key]);
    if (res.code !== 0) {
      throw new Error(`pressKey failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async reload(): Promise<void> {
    this.clearProbeCache();
    await this.run(["reload"]);
  }

  async goBack(): Promise<void> {
    this.clearProbeCache();
    await this.run(["back"]);
  }
}
