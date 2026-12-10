import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type {
  Clickability,
  InputKind,
  LoadingSign,
  ProgressSnapshot,
  OwnTabView,
  PageFacts,
  PageStateRaw,
  ScreenshotReason,
  SettleResult,
  Snapshot,
  Step,
  StepOutcome,
  TargetFacts,
  TypeTextResult,
} from "../../model/types";
import type { Engine, ProbeOptions, ProbeResult, SnapshotOptions } from "./Engine";
import { filterElementsByQuery, redactPageBlocks, redactSnapshot } from "./redaction";
import {
  LOADING_SIGNS_PROBE,
  buildProgressProbe,
  PAGE_FACTS_PROBE,
  PAGE_STATE_PROBE,
  buildClickableProbe,
  buildInputKindProbe,
  buildInputMarkProbe,
  buildInputStateProbe,
  buildSetDateProbe,
  buildSettleScript,
  PAGE_SCROLL_AMOUNT,
  buildScrollTargetProbe,
  buildTargetProbe,
  buildViewProbe,
  type ScrollResolution,
  type ViewportBox,
} from "./probes";
import {
  PageStateProbeSchema,
  ViewFactsSchema,
  composePageText,
  decideAutoScreenshot,
  joinBlocksToRefs,
  mergePopupElements,
  pngSize,
  type ViewFacts,
} from "./pageView";
import { parseSnapshot, resolveStep, type ParsedPageElement } from "./snapshotParser";
import { cdpTabGroups, type JoinTabGroup } from "./tabGroups";
import { browserWsUrl, pageTargets, type PageTarget } from "./cdpBrowser";
import { OwnTabs, type TabWatch } from "./ownTabs";

export type Exec = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface AgentBrowserEngineOptions {
  allowedOrigin: string;
  chromePath: string;
  profileDir: string;
  session: string;
  /**
   * CDP port or URL of an already running Chrome (e.g. "9222"). When set, the session attaches
   * to that browser and works in its own pinned tab instead of launching a Chromium:
   * one visible browser, one tab per session. chromePath and profileDir are then unused.
   */
  cdp?: string;
  /** With cdp: the Chrome tab group this session's tab joins (one group per agent), e.g. "lead". */
  tabGroup?: string;
  joinTabGroup?: JoinTabGroup;
  /** Without cdp: launch Chromium headless instead of in a window. */
  headless?: boolean;
  exec?: Exec;
  /**
   * The gate for a tab a click opened: why its URL may not be opened, or null. A refused tab is
   * closed. Default: the allowedOrigin check.
   */
  refuseNewTab?: (url: string) => string | null;
  /** Every page of the browser (default: CDP Target.getTargets on the browser endpoint). */
  pageTargets?: () => Promise<PageTarget[]>;
  /** How long a new tab may stay about:blank before it is closed (default 1.5 s). */
  newTabBlankWaitMs?: number;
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
      return buildScrollCommand(step, null);
    case "back":
      return ["back"];
    case "wait": {
      const clamped = Math.min(5000, Math.max(200, Math.round(step.ms)));
      return ["wait", String(clamped)];
    }
    case "click_at":
      throw new Error("click_at is several mouse commands: use buildClickAtCommands");
    case "wait_for":
    case "pick_date":
    case "dialog":
    case "route":
      throw new Error(`${step.action} is expanded by the runner, not sent to the engine as one command`);
    case "tab":
      throw new Error("a tab step is run by the engine's own tabs, not sent as one command");
  }
}

/** The mouse commands that click a page point (CSS px): move there, press and release the left button. */
export function buildClickAtCommands(step: Extract<Step, { action: "click_at" }>): string[][] {
  const x = String(Math.round(step.x));
  const y = String(Math.round(step.y));
  return [["mouse", "move", x, y], ["mouse", "down", "left"], ["mouse", "up", "left"]];
}

const CLICK_AT_ALONE_ERROR = "click_at must be the only step in an engine act() call";

/**
 * The scroll command for a step and its resolution: the page (today's 1000 px) when
 * there is no resolution or it is the page, else the marked container.
 */
export function buildScrollCommand(
  step: Extract<Step, { action: "scroll" }>,
  res: ScrollResolution | null,
): string[] {
  if (!res || res.scope === "page" || !res.selector) {
    return ["scroll", step.direction, String(res?.amount ?? PAGE_SCROLL_AMOUNT)];
  }
  return ["scroll", step.direction, String(res.amount), "--selector", res.selector];
}

/** What a resolved scroll moved, for the step's outcome. */
function scrollDetail(step: Extract<Step, { action: "scroll" }>, res: ScrollResolution | null): string | undefined {
  if (!res) return undefined;
  if (res.scope === "page") return "scrolled the page";
  const t = step.target;
  if (t && "role" in t) return `scrolled ${t.role} "${t.name}"`;
  if (t) return "scrolled the area under the point";
  return "scrolled the pop-up";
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
  /** E.g. "A JavaScript confirm dialog is blocking the page: \"Are you sure?\" …". */
  warning?: string;
  result?: {
    success?: boolean;
    ok?: boolean;
    error?: string;
    /** A page dialog interrupted the action. */
    dialogOpened?: boolean;
  };
}

/** A click checked before it runs; a checkbox goes through `check`, which runs its own checks. */
function isCheckedClick(step: Step): step is Extract<Step, { action: "click" }> {
  return step.action === "click" && step.role !== "checkbox";
}

/**
 * Why a checked click must not run, or null. Covered and disabled refuse it; hidden and
 * off-screen let it run, so agent-browser's own checks (and today's scroll retry) decide.
 */
function clickRefusal(step: Extract<Step, { action: "click" }>, check: Clickability): string | null {
  if (check.ok) return null;
  if (check.reason === "covered") return `covered by "${check.coveredBy}"`;
  if (check.reason === "disabled") return `${step.role} "${step.name}" is disabled`;
  return null;
}

/** The key to press for the last character typed, or null to type it as text. */
function keyForChar(ch: string): string | null {
  if (/^[A-Za-z0-9]$/.test(ch)) return ch;
  if (ch === " ") return "Space";
  return null;
}

/** The value `get value --json` printed, untrimmed, or null. */
function readValue(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as { data?: { value?: unknown } };
    return typeof parsed?.data?.value === "string" ? parsed.data.value : null;
  } catch {
    return null;
  }
}

const ClickableStateSchema = z.object({
  state: z.enum(["ok", "covered", "disabled", "hidden", "offscreen", "unknown"]),
  coveredBy: z.string().optional(),
});

const InputMarkSchema = z.object({ marked: z.boolean() });

const InputStateSchema = z.object({
  active: z
    .object({
      isTarget: z.boolean(),
      // Missing (an older probe) counts as unrelated: never type again on a guess.
      related: z.boolean().default(false),
      editable: z.boolean(),
      name: z.string(),
      value: z.string(),
    })
    .nullable(),
});

const SetDateSchema = z.object({ value: z.string().nullable() });

const InputKindSchema = z.object({
  kind: z.enum(["native_select", "native_date", "text", "combobox", "other", "unknown"]),
});

/** How long inputKind waits before it looks again when no element had the target's box. */
const INPUT_KIND_RETRY_SETTLE = { quietMs: 150, maxMs: 1000, loadingMaxMs: 1000 };
const LAYOUT_RETRY_MS = 150;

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
  label: z.string().optional(),
});

const ScrollResolutionSchema = z.object({
  scope: z.enum(["popup", "element", "page"]),
  selector: z.string().nullable(),
  amount: z.number().int().positive(),
});

const PageFactsSchema = z.object({
  moneyInPlay: z.boolean(),
  moneySignals: z.array(z.string()),
});

const SettleResultSchema = z.object({
  quietMs: z.number(),
  tookMs: z.number(),
  started: z.object({ urlChanged: z.boolean(), requests: z.number().int().nonnegative(), loading: z.boolean() }),
  mutations: z.number().int().nonnegative(),
});

const LoadingSignsSchema = z.array(
  z.object({
    kind: z.enum(["spinner", "skeleton", "progressbar", "busy", "text", "disabled_buttons"]),
    detail: z.string(),
  }),
);

const ProgressSnapshotSchema = z.object({
  url: z.string(),
  signs: LoadingSignsSchema,
  inflight: z.number().int().nonnegative(),
  textLength: z.number().int().nonnegative(),
  textHash: z.string(),
  found: z.array(z.boolean()),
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

/** A scroll aimed at an element by role and name: it needs the snapshot to find the ref. */
function isElementScroll(step: Step): step is Extract<Step, { action: "scroll" }> & {
  target: { role: string; name: string; nth?: number };
} {
  return step.action === "scroll" && step.target !== undefined && "role" in step.target;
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
  private readonly headless: boolean;
  private readonly cdp: string | undefined;
  private readonly tabGroup: { title: string; join: JoinTabGroup } | undefined;
  private readonly exec: Exec;
  /**
   * Elements from the latest `snapshot -i` (taken by snapshot() or describeTarget()),
   * reused by describeTarget() and the next act() on the same page within 60 s.
   */
  private probeCache: { url: string; elements: ParsedPageElement[]; at: number } | null = null;
  /** Bumped on every clear so a snapshot or probe still running after the page was acted on cannot refill the cache. */
  private probeGeneration = 0;
  /** Set by the first open(): only that one opens a blank tab first. */
  private openedOnce = false;
  /** In a shared browser (cdp): a command has bound this session to a tab, to close on stop(). */
  private boundTab = false;
  /** The tabs this session works in: the one it started in and those its clicks opened. */
  private readonly tabs: OwnTabs;
  private readonly targetsOverride: (() => Promise<PageTarget[]>) | undefined;
  /** The browser's DevTools endpoint, read once per browser. */
  private browserWs: string | null = null;

  private clearProbeCache(): void {
    this.probeGeneration++;
    this.probeCache = null;
  }

  constructor(opts: AgentBrowserEngineOptions) {
    this.allowedOrigin = opts.allowedOrigin === "*" ? null : new URL(opts.allowedOrigin).origin;
    this.chromePath = opts.chromePath;
    this.profileDir = opts.profileDir;
    this.session = opts.session;
    this.headless = opts.headless ?? false;
    this.cdp = opts.cdp?.trim() || undefined;
    this.tabGroup =
      this.cdp && opts.tabGroup ? { title: opts.tabGroup, join: opts.joinTabGroup ?? cdpTabGroups(this.cdp) } : undefined;
    this.exec = opts.exec ?? defaultExec;
    this.targetsOverride = opts.pageTargets;
    this.tabs = new OwnTabs({
      cli: (args) => this.run(args),
      targets: () => this.browserTargets(),
      moved: (targetId) => this.movedToTab(targetId),
      refuse: opts.refuseNewTab ?? ((url) => this.urlRefusal(url)),
      log: (line) => console.warn(`[engine ${this.session}] ${line}`),
      ...(opts.newTabBlankWaitMs !== undefined ? { blankWaitMs: opts.newTabBlankWaitMs } : {}),
    });
  }

  private urlRefusal(url: string): string | null {
    try {
      this.assertUrlAllowed(url);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /** Every page of the browser, with openers. */
  private async browserTargets(): Promise<PageTarget[]> {
    if (this.targetsOverride) return this.targetsOverride();
    try {
      if (!this.browserWs) {
        if (this.cdp) {
          this.browserWs = await browserWsUrl(this.cdp);
        } else {
          const res = await this.run(["get", "cdp-url"]);
          const url = unwrapTextOutput(res.stdout, "url").trim();
          if (res.code !== 0 || !/^wss?:\/\//.test(url)) throw new Error(`no cdp url: ${cliError(res)}`);
          this.browserWs = url;
        }
      }
      return await pageTargets(this.browserWs);
    } catch (err) {
      // A relaunched browser has a new endpoint.
      this.browserWs = null;
      throw err;
    }
  }

  /** The session now drives `targetId`: page caches are stale; in a shared window keep it live and grouped. */
  private async movedToTab(targetId: string): Promise<void> {
    this.clearProbeCache();
    if (!this.cdp) return;
    await this.run(["tab", "keep", "live"]).catch(() => undefined);
    if (this.tabGroup) await this.tabGroup.join(targetId, this.tabGroup.title);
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
    if (this.cdp) {
      // Attached to the owner's running browser: this session owns one tab and never falls
      // back to another session's tab (--pin-tab fails with tab_gone instead).
      return ["--session", this.session, "--cdp", this.cdp, "--pin-tab"];
    }
    const args = ["--session", this.session, "--profile", this.profileDir];
    if (this.chromePath) {
      args.push("--executable-path", this.chromePath);
    }
    if (!this.headless) args.push("--headed");
    return args;
  }

  /** Runs one CLI command, queued behind any earlier command for the same session. */
  private run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const key = this.session;
    const previous = sessionQueues.get(key) ?? Promise.resolve();
    const result = previous.then(() => this.execHealingTab(args));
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

  /**
   * Runs one command; in a shared browser (cdp) a closed pinned tab (someone closed it by hand)
   * otherwise fails every later command with tab_gone for good. Bind a fresh tab and retry once.
   */
  private async execHealingTab(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const res = await this.exec([...this.baseArgs(), ...args]);
    // Under --pin-tab any command binds this session to a tab, not just open().
    if (this.cdp && args[0] !== "close" && !(args[0] === "tab" && args[1] === "close")) this.boundTab = true;
    if (!this.cdp || res.code === 0 || !/tab_gone/.test(res.stderr + res.stdout)) return res;
    if (args[0] === "close" || (args[0] === "tab" && args[1] === "close")) return res;
    // A tab the session moved to (a pop-up) closed: back to the tab it came from.
    const back = await this.tabs.returnTarget().catch(() => null);
    if (back && (await this.exec([...this.baseArgs(), "tab", back])).code === 0) {
      this.tabs.movedTo(back);
      this.clearProbeCache();
      await this.exec([...this.baseArgs(), "tab", "keep", "live"]).catch(() => undefined);
      return this.exec([...this.baseArgs(), ...args]);
    }
    const fresh = await this.exec([...this.baseArgs(), "tab", "new", "about:blank", ...this.jsonIfGrouped()]);
    if (fresh.code !== 0) return res;
    this.tabs.reset();
    await this.joinGroup(fresh.stdout);
    this.openedOnce = true;
    this.clearProbeCache();
    await this.exec([...this.baseArgs(), "tab", "keep", "live"]).catch(() => undefined);
    console.warn(`[engine ${this.session}] its tab was closed; opened a new one`);
    return this.exec([...this.baseArgs(), ...args]);
  }

  /** Asks for --json output where the tab's targetId is needed to put the tab in its group. */
  private jsonIfGrouped(): string[] {
    return this.tabGroup ? ["--json"] : [];
  }

  /** Puts the tab that a `--json` command just bound into this session's tab group. */
  private async joinGroup(jsonStdout: string): Promise<void> {
    if (!this.tabGroup) return;
    let targetId: unknown;
    try {
      targetId = JSON.parse(jsonStdout)?.data?.targetId;
    } catch {
      return;
    }
    if (typeof targetId === "string") await this.tabGroup.join(targetId, this.tabGroup.title);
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
    if (this.cdp) return;
    fs.mkdirSync(this.profileDir, { recursive: true });
  }

  async stop(): Promise<void> {
    if (this.cdp && this.boundTab) {
      // The browser is not ours: close only this session's tabs, then detach.
      await this.tabs.release().catch(() => undefined);
      try {
        await this.run(["tab", "close"]);
      } catch {
        // Tab already gone.
      }
    }
    try {
      await this.run(["close"]);
    } catch {
      // Ignore if already closed.
    }
    this.tabs.reset();
    this.browserWs = null;
  }

  async ownTabs(): Promise<OwnTabView[]> {
    return this.tabs.list();
  }

  async releaseTabs(): Promise<void> {
    await this.tabs.release();
  }

  /** The tab a step that may open a tab runs in; null for other steps or when unknown. */
  private async watchTabs(steps: Step[]): Promise<TabWatch | null> {
    if (!steps.some((s) => s.action === "click" || s.action === "press" || s.action === "click_at")) return null;
    return this.tabs.beforeStep();
  }

  /** Decides on the tabs the watched steps opened and notes them on the last outcome. */
  private async noteNewTabs(watch: TabWatch | null, outcomes: StepOutcome[]): Promise<void> {
    if (!watch || outcomes.length === 0) return;
    const reports = await this.tabs.afterStep(watch);
    if (reports.length > 0) outcomes[outcomes.length - 1].newTabs = reports;
  }

  async open(url: string): Promise<void> {
    this.clearProbeCache();
    this.assertUrlAllowed(url);
    if (!this.openedOnce) {
      // A new session opens a blank tab first, then the address (interaction know-how, idea 11):
      // the first page then loads in a tab that has finished starting up.
      this.openedOnce = true;
      const blank = await this.run(["open", "about:blank", ...this.jsonIfGrouped()]);
      await this.joinGroup(blank.stdout);
      if (this.cdp) {
        // In a shared window only one tab is in front; Chrome throttles the rest, which would
        // stall the helpers working in background tabs.
        await this.run(["tab", "keep", "live"]).catch(() => undefined);
      }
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
    await this.tabs.ensureCurrent();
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
    await this.tabs.ensureCurrent();

    const tabStep = steps.find((s): s is Extract<Step, { action: "tab" }> => s.action === "tab");
    if (tabStep) {
      if (steps.length !== 1) {
        return [{ step: tabStep, ok: false, status: "failed", error: "a tab step must be the only step in an engine act() call", ms: 0 }];
      }
      return [await this.tabs.runStep(tabStep)];
    }

    const pointStep = steps.find((s): s is Extract<Step, { action: "click_at" }> => s.action === "click_at");
    if (pointStep) {
      // The runner checks each point against a fresh screenshot one step at a time, so a
      // point click never rides along with other steps.
      if (steps.length !== 1) {
        return [{ step: pointStep, ok: false, status: "failed", error: CLICK_AT_ALONE_ERROR, ms: 0 }];
      }
      const watch = await this.watchTabs(steps);
      const outcomes = [await this.clickAt(pointStep)];
      await this.noteNewTabs(watch, outcomes);
      return outcomes;
    }

    const startResolve = Date.now();
    const needsSnapshot = steps.some((s) => isDomStep(s) || isElementScroll(s));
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
    const details: (string | undefined)[] = [];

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
        details.push(undefined);
        continue;
      }

      if (step.action === "scroll") {
        let point: { x: number; y: number } | null = null;
        if (isElementScroll(step)) {
          const { role, name, nth } = step.target;
          const resolved = resolveStep(elements, { action: "click", role, name, ...(nth !== undefined ? { nth } : {}) });
          if ("error" in resolved) {
            return [{ step, ok: false, status: "failed", error: resolved.error, ms: Date.now() - startResolve }];
          }
          point = await this.elementCentre(resolved.ref);
        } else if (step.target && "x" in step.target) {
          point = { x: Math.round(step.target.x), y: Math.round(step.target.y) };
        }
        // An element whose box cannot be read falls back to today's page scroll.
        const res = isElementScroll(step) && !point ? null : await this.resolveScroll(point);
        commands.push(formatBatchCommand(buildScrollCommand(step, res)));
        resolvedRefs.push(null);
        details.push(scrollDetail(step, res));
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
        details.push(undefined);
      } else {
        commands.push(formatBatchCommand(buildCommand(step)));
        resolvedRefs.push(null);
        details.push(undefined);
      }
    }
    const skipped = (from: number, error: string): StepOutcome[] =>
      steps.slice(from).map((step) => ({ step, ok: false, status: "failed" as const, error, ms: 0 }));

    // Each click is checked just before the batch that ends with it, so a batch never runs
    // past a click: [fill, select, click] stays one batch, a later click starts the next.
    const outcomes: StepOutcome[] = [];
    let from = 0;
    while (from < steps.length) {
      let to = from;
      while (to < steps.length - 1 && !isCheckedClick(steps[to])) to++;
      const last = steps[to];
      let refusal: string | null = null;
      if (isCheckedClick(last) && resolvedRefs[to]) {
        const check = await this.checkRef(resolvedRefs[to]!);
        refusal = clickRefusal(last, check);
      }
      // A refused click: the steps before it in its batch still run, the click does not.
      const runTo = refusal ? to - 1 : to;
      if (runTo >= from) {
        const watch = await this.watchTabs(steps.slice(from, runTo + 1));
        const part = await this.runBatch(
          steps.slice(from, runTo + 1),
          commands.slice(from, runTo + 1),
          resolvedRefs.slice(from, runTo + 1),
          details.slice(from, runTo + 1),
        );
        await this.noteNewTabs(watch, part);
        outcomes.push(...part);
        const stop = part.find((o) => !o.ok || o.dialog);
        if (stop) {
          const error = stop.ok ? "skipped: a page dialog is open" : "skipped after earlier failure";
          return [...outcomes, ...skipped(runTo + 1, error)];
        }
      }
      if (refusal) {
        outcomes.push({ step: last, ok: false, status: "failed", error: refusal, ms: 0 });
        return [...outcomes, ...skipped(to + 1, "skipped after earlier failure")];
      }
      from = to + 1;
    }
    return outcomes;
  }

  /**
   * Runs steps as one `batch --bail --json` and maps the results. A step whose result says a
   * page dialog opened gets `dialog` (when one is still open: alerts are accepted by the CLI)
   * and the steps after it are skipped.
   */
  private async runBatch(
    steps: Step[],
    commands: string[],
    resolvedRefs: (string | null)[],
    details: (string | undefined)[],
  ): Promise<StepOutcome[]> {
    const withDetail = (o: StepOutcome, i: number): StepOutcome =>
      o.ok && details[i] !== undefined ? { ...o, detail: details[i] } : o;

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
      return steps.map((step, i) => withDetail({ step, ok: true, status: "ok", ms: perStepMs }, i));
    }

    const outcomes: StepOutcome[] = [];
    let bailed: string | null = null;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (bailed) {
        outcomes.push({ step, ok: false, status: "failed", error: bailed, ms: 0 });
        continue;
      }

      const entry = entries[i];
      if (!entry) {
        bailed = "skipped after earlier failure";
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
        const opened = (payload as { dialogOpened?: unknown }).dialogOpened === true;
        const dialog = opened ? await this.openDialog(entry) : null;
        outcomes.push(withDetail({ step, ok: true, status: "ok", ms: perStepMs, ...(dialog ? { dialog } : {}) }, i));
        if (dialog) bailed = "skipped: a page dialog is open";
      } else {
        bailed = "skipped after earlier failure";
        const errMsg =
          (typeof payload.error === "string" && payload.error) ||
          (typeof entry.error === "string" && entry.error) ||
          `step ${i} failed`;
        outcomes.push({ step, ok: false, status: "failed", error: errMsg, ms: perStepMs });
      }
    }

    return outcomes;
  }

  /**
   * The dialog a step opened, if it is still open (`dialog status`); alerts the CLI accepted
   * by itself give null. When the status cannot be read, the step's warning gives the message.
   */
  private async openDialog(entry: BatchEntry): Promise<{ message: string } | null> {
    try {
      const res = await this.run(["dialog", "status", "--json"]);
      if (res.code === 0) {
        const parsed = JSON.parse(res.stdout.trim()) as { data?: { hasDialog?: unknown; message?: unknown } };
        const data = parsed?.data;
        if (data && typeof data.hasDialog === "boolean") {
          return data.hasDialog ? { message: typeof data.message === "string" ? data.message : "" } : null;
        }
      }
    } catch {
      // Fall back to the warning below.
    }
    const warning = typeof entry.warning === "string" ? entry.warning : "";
    const m = /"([^"]*)"/.exec(warning);
    return { message: m ? m[1] : "" };
  }

  /**
   * The click check on a resolved ref: reads its box, runs the clickable probe, and when the
   * target is off-screen or covered scrolls it into view and to the centre and checks again.
   * Ok when it cannot tell (no box, probe failed): the click then runs as before.
   */
  private async checkRef(ref: string): Promise<Clickability> {
    try {
      let box = await this.boxOf(ref);
      if (!box) return { ok: true };
      let state = await this.clickableState(box, false);
      if (state.state === "offscreen" || state.state === "covered") {
        await this.run(["scrollintoview", ref]);
        box = await this.boxOf(ref);
        if (!box) return { ok: true };
        state = await this.clickableState(box, true);
      }
      switch (state.state) {
        case "covered":
          return { ok: false, reason: "covered", coveredBy: state.coveredBy ?? "something" };
        case "disabled":
        case "hidden":
        case "offscreen":
          return { ok: false, reason: state.state };
        default:
          return { ok: true };
      }
    } catch {
      return { ok: true };
    }
  }

  private async clickableState(box: ViewportBox, centre: boolean): Promise<z.infer<typeof ClickableStateSchema>> {
    const res = await this.run(["eval", "-b", Buffer.from(buildClickableProbe(box, centre), "utf8").toString("base64")]);
    return parseProbeOutput(res, ClickableStateSchema).value ?? { state: "unknown" };
  }

  /** A ref's box in viewport CSS px, or null. */
  private async boxOf(ref: string): Promise<ViewportBox | null> {
    const res = await this.run(["get", "box", ref]);
    if (res.code !== 0) return null;
    return parseBox(res.stdout);
  }

  /** The ref of a step's target from the latest snapshot of this page (or a fresh one), or null. */
  private async refFor(step: Step): Promise<string | null> {
    if (!isDomStep(step)) return null;
    let elements: ParsedPageElement[] | null = null;
    const cached = this.probeCache;
    if (cached && Date.now() - cached.at <= PROBE_CACHE_MAX_AGE_MS) {
      try {
        if ((await this.url()) === cached.url && this.probeCache === cached) elements = cached.elements;
      } catch {
        elements = null;
      }
    }
    if (!elements) {
      this.clearProbeCache();
      const generation = this.probeGeneration;
      elements = await this.snapshotElements();
      if (generation === this.probeGeneration) {
        try {
          this.probeCache = { url: await this.url(), elements, at: Date.now() };
        } catch {
          // No cache without an address.
        }
      }
    }
    const resolved = resolveStep(elements, step);
    return "ref" in resolved ? resolved.ref : null;
  }

  async checkClickable(step: Step): Promise<Clickability> {
    if (step.action !== "click") return { ok: true };
    try {
      const ref = await this.refFor(step);
      return ref ? await this.checkRef(ref) : { ok: true };
    } catch {
      return { ok: true };
    }
  }

  /**
   * Clears the field, types all but the last character, then presses the last one as a real
   * key. If the focus moved into another input that belongs to the target (an autocomplete
   * overlay), types the text again there; into an unrelated input it types nothing more and
   * fails. Reads the value back from where the text went. The text never appears in an error.
   */
  async typeText(step: Step, value: string): Promise<TypeTextResult> {
    const ref = await this.refFor(step).catch(() => null);
    if (!ref) return { ok: false, readBack: null };
    this.clearProbeCache();
    const cleared = await this.run(["fill", ref, "--", ""]);
    if (cleared.code !== 0) return { ok: false, readBack: null };
    // The box is read after clearing: a field can move as it takes focus or loses its value
    // (wikipedia.org's search box shifts 26 px while its overlay opens). If no element has the
    // box by the time the mark probe runs, the layout was still moving: read it again once.
    const token = randomUUID().replace(/-/g, "").slice(0, 12);
    let box: ViewportBox | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      box = await this.boxOf(ref).catch(() => null);
      if (!box) break;
      if ((await this.evalJson(buildInputMarkProbe(box, token), InputMarkSchema))?.marked) break;
      if (attempt === 0) await new Promise((r) => setTimeout(r, LAYOUT_RETRY_MS));
    }

    const chars = Array.from(value);
    const head = chars.slice(0, -1).join("");
    const lastKey = chars.length > 0 ? keyForChar(chars[chars.length - 1]) : null;
    // Each command must succeed; a failed one ends the attempt (its text is never reported).
    const sendAll = async (commands: string[][]): Promise<boolean> => {
      for (const cmd of commands) if ((await this.run(cmd)).code !== 0) return false;
      return true;
    };
    const keys = (typeHead: (text: string) => string[]): string[][] =>
      lastKey ? [...(head ? [typeHead(head)] : []), ["press", "--", lastKey]] : value ? [typeHead(value)] : [];
    if (!(await sendAll(keys((text) => ["type", ref, "--", text])))) return { ok: false, readBack: null };

    const state = (await this.evalJson(buildInputStateProbe(token, box), InputStateSchema))?.active ?? null;
    if (state && !state.isTarget && state.editable) {
      const focusMovedTo = state.name || "another input";
      // The page moved the focus into another input while typing. The fill was approved for the
      // target only: type again there only when that input belongs to the target (an overlay
      // pop-up, the same combobox, an aria-controls / aria-owns link). Otherwise touch nothing.
      if (!state.related) return { ok: false, readBack: null, focusMovedTo };
      let readBack = state.value;
      if (readBack !== value) {
        const selectAll = ["press", "--", process.platform === "darwin" ? "Meta+a" : "Control+a"];
        if (!(await sendAll([selectAll, ...keys((text) => ["keyboard", "type", "--", text])]))) {
          return { ok: false, readBack: null, focusMovedTo };
        }
        const again = (await this.evalJson(buildInputStateProbe(token, box), InputStateSchema))?.active ?? null;
        readBack = again ? again.value : readBack;
      }
      return { ok: readBack === value, readBack, focusMovedTo };
    }
    const got = await this.run(["get", "value", ref, "--json"]);
    const readBack = got.code === 0 ? readValue(got.stdout) : null;
    return { ok: readBack === value, readBack };
  }

  async setValueDirect(step: Step, value: string): Promise<boolean> {
    const kind = await this.inputKind(step);
    if (kind !== "native_select" && kind !== "native_date") return false;
    const ref = await this.refFor(step).catch(() => null);
    if (!ref) return false;
    this.clearProbeCache();
    if (kind === "native_select") {
      // By the visible label first, then by option value.
      const byLabel = await this.run(["select", ref, "--by", "label", "--", value]);
      if (byLabel.code === 0) return true;
      return (await this.run(["select", ref, "--", value])).code === 0;
    }
    const set = await this.run(["fill", ref, "--", value]);
    if (set.code === 0) {
      const got = await this.run(["get", "value", ref, "--json"]);
      if (got.code === 0 && readValue(got.stdout) === value) return true;
    }
    // Chrome's tree shows a date input as Day, Month, Year spin buttons and a picker button,
    // which fill refuses: set the input that part sits in through its own value setter.
    const box = await this.boxOf(ref).catch(() => null);
    if (!box) return false;
    const res = await this.evalJson(buildSetDateProbe(box, value), SetDateSchema);
    return res?.value === value;
  }

  async inputKind(step: Step): Promise<InputKind> {
    try {
      const ref = await this.refFor(step);
      if (!ref) return "other";
      await this.run(["scrollintoview", ref]);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          // No element had the box: the page was still moving (a scroll, an overlay opening).
          // Let it settle, read the box again and look once more.
          try {
            await this.settle(INPUT_KIND_RETRY_SETTLE);
          } catch {
            await new Promise((r) => setTimeout(r, LAYOUT_RETRY_MS));
          }
        }
        const box = await this.boxOf(ref);
        if (!box) return "other";
        const kind = (await this.evalJson(buildInputKindProbe(box), InputKindSchema))?.kind ?? "other";
        if (kind !== "unknown") return kind;
      }
      return "other";
    } catch {
      return "other";
    }
  }

  async dialogStatus(): Promise<{ open: boolean; message: string } | null> {
    try {
      const res = await this.run(["dialog", "status", "--json"]);
      if (res.code !== 0) return null;
      const parsed = JSON.parse(res.stdout.trim()) as { data?: { hasDialog?: unknown; message?: unknown } };
      const data = parsed?.data;
      if (!data || typeof data.hasDialog !== "boolean") return null;
      return { open: data.hasDialog, message: data.hasDialog && typeof data.message === "string" ? data.message : "" };
    } catch {
      return null;
    }
  }

  async dialog(answer: { accept: boolean; text?: string }): Promise<void> {
    this.clearProbeCache();
    const args = answer.accept
      ? ["dialog", "accept", ...(answer.text !== undefined ? ["--", answer.text] : [])]
      : ["dialog", "dismiss"];
    const res = await this.run(args);
    if (res.code !== 0) {
      throw new Error(`agent-browser dialog ${answer.accept ? "accept" : "dismiss"} failed (${res.code}): ${cliError(res)}`);
    }
  }

  /** Runs a probe and parses its JSON, or null when it fails. */
  private async evalJson<T>(probe: string, schema: z.ZodType<T>): Promise<T | null> {
    try {
      const res = await this.run(["eval", "-b", Buffer.from(probe, "utf8").toString("base64")]);
      return parseProbeOutput(res, schema).value;
    } catch {
      return null;
    }
  }

  /** Clicks a page point with the mouse; any action clears the probe cache. */
  private async clickAt(step: Extract<Step, { action: "click_at" }>): Promise<StepOutcome> {
    this.clearProbeCache();
    const commands = buildClickAtCommands(step).map(formatBatchCommand);
    const start = Date.now();
    const res = await this.run(["batch", "--bail", "--json", ...commands]);
    const ms = Date.now() - start;
    const entries = parseBatchResults(res.stdout);
    if (entries === null) {
      return { step, ok: false, status: "failed", error: res.stderr.trim() || res.stdout.trim() || `batch failed with exit code ${res.code}`, ms };
    }
    for (let i = 0; i < commands.length; i++) {
      const entry = entries[i];
      if (!entry) {
        if (entries.length === 0 && res.code === 0) break;
        return { step, ok: false, status: "failed", error: res.stderr.trim() || `batch exited with code ${res.code}`, ms };
      }
      const payload = entry.result && typeof entry.result === "object" ? entry.result : entry;
      const ok = payload.success === true || (payload.success === undefined && payload.ok !== false && !payload.error);
      if (!ok) {
        const error =
          (typeof payload.error === "string" && payload.error) ||
          (typeof entry.error === "string" && entry.error) ||
          `${commands[i]} failed`;
        return { step, ok: false, status: "failed", error, ms };
      }
    }
    return { step, ok: true, status: "ok", ms };
  }

  /** Centre of a ref's box in viewport CSS px after bringing it into view, or null. */
  private async elementCentre(ref: string): Promise<{ x: number; y: number } | null> {
    try {
      await this.run(["scrollintoview", ref]);
      const boxRes = await this.run(["get", "box", ref]);
      if (boxRes.code !== 0) return null;
      const box = parseBox(boxRes.stdout);
      if (!box) return null;
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    } catch {
      return null;
    }
  }

  /** Runs the scroll probe; null (today's page scroll) when it fails. */
  private async resolveScroll(point: { x: number; y: number } | null): Promise<ScrollResolution | null> {
    try {
      const marker = randomUUID().replace(/-/g, "").slice(0, 12);
      const probe = buildScrollTargetProbe(point, marker);
      const res = await this.run(["eval", "-b", Buffer.from(probe, "utf8").toString("base64")]);
      return parseProbeOutput(res, ScrollResolutionSchema).value;
    } catch {
      return null;
    }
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

  /**
   * Facts about the element under a page point (CSS px), or the reason there are none.
   * Reads the point directly: no snapshot, scroll or box, so the page is not moved.
   */
  async probePoint(
    point: { x: number; y: number },
    describe: string,
    opts: ProbeOptions = {},
  ): Promise<ProbeResult<TargetFacts>> {
    try {
      if (opts.signal?.aborted) return probeFail("aborted");
      const probe = buildTargetProbe(Math.round(point.x), Math.round(point.y), describe);
      const res = await this.run(["eval", "-b", Buffer.from(probe, "utf8").toString("base64")]);
      return parseProbeOutput(res, TargetFactsSchema);
    } catch (err) {
      return probeFail("exception", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * One in-page settle (installs the DOM and request counters on first use in a document).
   * Throws when the script cannot run or answer, e.g. the page was replaced mid-wait.
   */
  async settle(opts: { quietMs: number; maxMs: number; loadingMaxMs: number }): Promise<SettleResult> {
    const res = await this.run(["eval", "-b", Buffer.from(buildSettleScript(opts), "utf8").toString("base64")]);
    const parsed = parseProbeOutput(res, SettleResultSchema);
    if (!parsed.value) throw new Error(`settle failed: ${parsed.reason}${parsed.detail ? ` (${parsed.detail})` : ""}`);
    return parsed.value;
  }

  /** Loading signs in main content and open pop-ups. Throws when the probe cannot run or answer. */
  async loadingSigns(): Promise<LoadingSign[]> {
    const res = await this.run(["eval", "-b", Buffer.from(LOADING_SIGNS_PROBE, "utf8").toString("base64")]);
    const parsed = parseProbeOutput(res, LoadingSignsSchema);
    if (!parsed.value) throw new Error(`loading signs failed: ${parsed.reason}${parsed.detail ? ` (${parsed.detail})` : ""}`);
    return parsed.value;
  }

  /** Address, loading signs, open requests and a text fingerprint in one probe. Throws when it cannot run or answer. */
  async progress(find: readonly string[] = []): Promise<ProgressSnapshot> {
    const res = await this.run(["eval", "-b", Buffer.from(buildProgressProbe(find), "utf8").toString("base64")]);
    const parsed = parseProbeOutput(res, ProgressSnapshotSchema);
    if (!parsed.value) throw new Error(`progress failed: ${parsed.reason}${parsed.detail ? ` (${parsed.detail})` : ""}`);
    return parsed.value;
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

  /**
   * Facts for the compact page view: the page-state probe, then `snapshot -i` (its refs are
   * the newest and act() may reuse them), joined by ref; names, values and text redacted as
   * in snapshot().
   */
  async pageState(opts: ProbeOptions = {}): Promise<ProbeResult<PageStateRaw>> {
    try {
      if (opts.signal?.aborted) return probeFail("aborted");
      await this.tabs.ensureCurrent();
      this.clearProbeCache();
      const generation = this.probeGeneration;
      const res = await this.run(["eval", "-b", Buffer.from(PAGE_STATE_PROBE, "utf8").toString("base64")]);
      const probed = parseProbeOutput(res, PageStateProbeSchema);
      if (!probed.value) return probeFail(probed.reason ?? "eval-failed", probed.detail);
      if (opts.signal?.aborted) return probeFail("aborted");
      const snap = await this.run(["snapshot", "-i"]);
      if (snap.code !== 0) return probeFail("snapshot-failed", cliError(snap));
      const elements = parseSnapshot(unwrapTextOutput(snap.stdout, "snapshot"));
      const { sensitive, truncated, ...raw } = probed.value;
      if (generation === this.probeGeneration) {
        this.probeCache = { url: raw.url, elements, at: Date.now() };
      }
      const joined = joinBlocksToRefs(raw.blocks, elements, { truncated });
      const red = redactPageBlocks(raw.url, raw.title, joined);
      return {
        value: {
          ...raw,
          blocks: red.blocks,
          ...(sensitive || red.hasSensitiveValue ? { hasSensitiveValue: true } : {}),
          ...(truncated ? { truncated: true } : {}),
        },
      };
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
