import { TaskQueue } from "./taskQueue";
import { internalHostReason } from "./internalHost";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Engine, ProbeOptions, ProbeResult } from "../adapters/engine/Engine";
import type {
  LlmAdapter,
  LlmCallResponse,
  LlmToolUse,
} from "../adapters/llm/Llm";
import type {
  AuthService,
  SubmitApprovalDecisionInput,
  SubmitApprovalDecisionResult,
} from "../auth/Auth";
import type {
  EpisodeWriter,
  Learner,
  PersonaService,
  Retriever,
  SignatureBuilder,
  SkillService,
} from "../model/memory/Memory";
import { DEFAULT_AGENT_LIMITS, type AgentLimits } from "../model/providers";
import type { Store } from "../model/store/Store";
import type { SpanRef } from "../model/telemetry";
import { NOOP_TELEMETRY, type ActiveSpan, type Telemetry } from "../monitor/Telemetry";
import type {
  AppSettings,
  ApprovalDecision,
  ApprovalLevel,
  ApprovalRecord,
  ApprovalStatus,
  Channel,
  Checkpoint,
  FinishClaim,
  GateDecisionRecord,
  GateFacts,
  ProbeStatus,
  HandoffOutcome,
  HandoffRecord,
  PageSignature,
  PersonaFact,
  SkillRecord,
  Snapshot,
  Step,
  StepOutcome,
  TargetFacts,
  TaskEvent,
  TaskRecord,
  TaskScope,
  TaskStatus,
  TerminalTaskStatus,
  ToolCallRecord,
  InputKind,
  PageElement,
  PageStateRaw,
  PageViewMemory,
  StepExpect,
  LinkChannel,
} from "../model/types";
import { WAIT_FOR_MAX_SECONDS } from "../model/types";
import {
  addCheckedItem,
  addCriterion,
  clearInflightScript,
  clearInflightStep,
  createInitialCheckpoint,
  formatStepSummary,
  formatWaitForText,
  incrementFinishRejections,
  setInflightScript,
  setInflightStep,
  setNextIntention,
} from "./checkpoint";
import { runScript } from "./script/sandbox";
import { formatScriptResult, scriptOutcomeIsError } from "./script/report";
import { PRIMITIVES, type ScriptHost, type ScriptStop } from "./script/types";
import { canonicalToolName, isObserveTool } from "./primitives/toolNames";
import {
  expandComposite,
  hasTarget,
  MAX_MONTH_STEPS,
  nameMatchesDate,
  nextDatePickerStep,
  stepTarget,
} from "./primitives/composite";
import { checkExpectation } from "./primitives/expectations";
import { findNoiseDismissal } from "./primitives/noiseRules";
import { describeNewTab, describeOutcome } from "./primitives/outcome";
import { ACT_PAGE_VIEW_MARKER, renderPageView } from "./primitives/pageView";
import {
  DEFAULT_WAIT_LIMIT_MS,
  POLL_MS,
  SETTLE_OPTIONS,
  STALL_MS,
  waitAfterStep,
  waitSummary,
  type WaitSummary,
} from "./primitives/waitAfterStep";
import { formatWaitFor, loadingLine, parseWaitForArgs, signsText, waitForPage } from "./primitives/progress";
import { formatOwnerNow, verifyTaskCompletion } from "./completion";
import { extractAmountFromText } from "./gate";
import { classifyScope } from "./scope";
import { formatDecision, formatSearchResults, type DecisionQuestion, type WebTools } from "../adapters/web/parallel";
import type { HelperRunner } from "./helpers";
import { orchestratorRoundNote, previousTaskContext, toolsForTurn } from "./orchestration";
import { readPages } from "./readPage";
import { leaksPrompt, leakyUrlCheck, PROMPT_LEAK_REASON, recordLeakBlock, redactPrompt, stepLeak } from "./leakGuard";
import { RUNNER_TOOLS } from "./tools";
import { seek } from "./seek";
import { COMPOSE_MIN_FILL_CHARS, composedApprovalNote, composeOwnerText, uncomposedLongFill } from "./compose";
import { isConsentDismissal } from "./consent";
import { formatSnapshotText } from "./snapshotText";
import { clickWasCovered, resolveClickPoint, type ScreenshotStamp } from "./visualView";
import {
  buildLlmContext,
  type ContextToolCall,
  type ContextToolResult,
  type ContextTurn,
} from "./contextBuilder";
import type {
  Gate,
  LiveBrowserFrame,
  OriginCheckResult,
  ReplaySkillResult,
  Runner,
  RunnerMessageInput,
  RunnerStatus,
  StartTaskResult,
  StepClassification,
  SubmitMessageResult,
} from "./Runner";

const BASIC_APPROVAL_LABEL_PATTERN =
  /\b(pay|place (your )?order|buy now|confirm (order|payment)|complete (purchase|order)|submit order)\b/i;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SECRET_REJECTION_REASON =
  "Passcodes and codes must only be entered on the approval page. Please change your passcode now.";

const TELEGRAM_MISSING_REASON =
  "Approval and verification links go to Telegram or a confirmed email, and neither reaches this user (no Telegram chat linked and no email confirmed on their account page)";

const OUTCOME_UNKNOWN_TEXT =
  "Process restarted mid-step; outcome unknown. Do not assume this step succeeded or re-run blindly—inspect the page first.";

const WAITER_POLL_MS = 50;

// The probes share one browser session and run one after the other, target
// first: worst case 4 s per click before the gate falls back to its word rules.
const TARGET_FACTS_TIMEOUT_MS = 2_500;
const PAGE_FACTS_TIMEOUT_MS = 1_500;
const SCOPE_WAIT_MS = 5_000;

/** Seconds a `wait_for` step waits when it gives none. */
const WAIT_FOR_DEFAULT_SECONDS = 10;
/** Most characters of page text kept in an act's snapshot. */
const ACT_PAGE_TEXT_MAX = 6_000;

/** One act call in progress: what ran, what the gate said, and the newest page read. */
interface ActRun {
  task: TaskRecord;
  control: ActiveRunControl;
  turn: number;
  llmCallId: string | null;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  settings: AppSettings;
  startMs: number;
  currentUrl: string;
  outcomes: StepOutcome[];
  /** Outcome lines and notes (a dismissed banner), in order. */
  lines: string[];
  approvalIds: string[];
  gateDecisions: GateDecisionRecord[];
  /** The newest page read in this act; `controls` includes controls with no ref. */
  page: { raw: PageStateRaw | null; snap: Snapshot; controls: PageElement[]; complete: boolean } | null;
  /** No step has run since `page` was read. */
  pageFresh: boolean;
  anyChanged: boolean;
  stepIndex: number;
  /** Set when a run_script called this act: gate stops come back as data, never an approval. */
  script: ScriptCall | null;
}

/** A primitive running inside a run_script: its row points at the script's row. */
interface ScriptCall {
  parentToolCallId: string;
}

/** What a tool handler reports; `scriptStop` only ever comes from a primitive in a run_script. */
interface ToolRunResult {
  isError: boolean;
  terminated: boolean;
  cancelled: boolean;
  scriptStop?: ScriptStop;
  /** Time spent waiting on pages, recorded on the tool's span. */
  wait?: WaitSummary;
}

/** What the act does after one step: go on, stop (with why), or leave the task. */
type ActFlow =
  | { kind: "continue" }
  | {
      kind: "stop";
      reason: string;
      error: boolean;
      needsReinforce?: boolean;
      missing?: string;
      dialog?: boolean;
      scriptStop?: ScriptStop;
    }
  | { kind: "exit"; result: { isError: boolean; terminated: boolean; cancelled: boolean } };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs a probe and reports how it went; `value` is null unless status is "ok".
 * `reason` is the engine's code for a missing answer ("no-result" when it gave none);
 * on timeout the probe is aborted so it sends no more browser commands.
 */
async function probeWithStatus<T>(
  fn: (opts: ProbeOptions) => Promise<ProbeResult<T>>,
  ms: number
): Promise<{ value: T | null; status: ProbeStatus; reason?: string; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  type Result = { value: T | null; status: ProbeStatus; reason?: string; error?: string };
  try {
    return await Promise.race<Result>([
      Promise.resolve()
        .then(() => fn({ signal: controller.signal }))
        .then(
          (res): Result =>
            res?.value === null || res?.value === undefined
              ? {
                  value: null,
                  status: "error",
                  reason: res?.reason ?? "no-result",
                  error: res?.detail ? `${res?.reason ?? "no-result"}: ${res.detail}` : (res?.reason ?? "no result"),
                }
              : { value: res.value, status: "ok" },
          (err: unknown): Result => ({
            value: null,
            status: "error",
            reason: "exception",
            error: errorText(err),
          })
        ),
      new Promise<Result>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ value: null, status: "timeout", reason: "timeout" });
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Wraps a plain null-or-value probe as a ProbeResult. */
async function asProbeResult<T>(value: Promise<T | null>): Promise<ProbeResult<T>> {
  const v = await value;
  return v === null || v === undefined ? { value: null } : { value: v };
}

/** Runs a probe and gives `null` on any error or when it takes longer than `ms`. */
async function probeOrNull<T>(
  fn: () => Promise<T | null>,
  ms: number
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(fn)
        .catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Dependencies injected into `TaskRunner`. */
export interface TaskRunnerDeps {
  /** The one task slot shared with every other user's runner (default: a queue of its own). */
  queue?: TaskQueue;
  /** The channels send_message may use: the ones that reach this runner's user (default: all). */
  channels?: ReadonlySet<Channel>;
  store: Store;
  engine: Engine;
  llm: LlmAdapter;
  shopUrl: string;
  allowRealWeb: boolean;
  gate?: Gate;
  auth?: AuthService;
  detectVerificationGate?: (snapshot: Snapshot) => string | null;
  getPortalBaseUrl?: () => string;
  getApprovalBaseUrl?: () => string;
  screenshotDir?: string;
  signatureBuilder?: SignatureBuilder;
  retriever?: Retriever;
  persona?: PersonaService;
  skills?: SkillService;
  episodes?: EpisodeWriter;
  learner?: Learner;
  /** True when Telegram reaches this runner's user (a bot is set up and they linked a chat). */
  telegramConfigured?: () => boolean | Promise<boolean>;
  /**
   * Where a phone task's approval and verification links go besides the call: the user's linked
   * Telegram, else their confirmed email, else null (the task cannot wait for one). Without it,
   * `telegramConfigured` decides alone.
   */
  linksGoTo?: () => Promise<LinkChannel | null>;
  onAfterTaskFinished?: (taskId: string) => void | Promise<void>;
  now?: () => Date;
  /**
   * Model for classifying a new task's goal as look-up or action. When unset,
   * new tasks are not classified and keep the stored default scope ("action").
   */
  scopeModel?: string;
  /** Diagnostic log line sink (probe failures, background scope errors). Defaults to silent. */
  log?: (line: string) => void;
  /** Web search and grounded decisions (Parallel). Without it, web_search/web_decide return an error. */
  webTools?: WebTools | null;
  /** Parallel helper agents. Without it, run_helpers returns an error. */
  helpers?: HelperRunner | null;
  /** The app's own hosts, which read_page refuses: "host", "host:port" or ":port". */
  readOwnHosts?: () => readonly string[];
  /** CATScan: spans for tasks, turns, tools, scripts, gates and waits. Default: records nothing. */
  telemetry?: Telemetry;
  /** The owner's limits (helper rounds, seek moves), read when used; default as before settings. */
  limits?: () => AgentLimits;
  /** The owner's IANA time zone, read each turn; the lead's "today" and the finish check's. Default UTC. */
  timeZone?: () => string;
}

interface WaiterEntry<T> {
  resolve: (value: T) => void;
  settled: boolean;
}

interface ActiveRunControl {
  taskId: string;
  cancelRequested: boolean;
  startedAtMs: number;
  approvalWaiters: Map<string, WaiterEntry<ApprovalStatus | "cancelled">>;
  handoffWaiters: Map<string, WaiterEntry<HandoffOutcome>>;
  userWaiter: WaiterEntry<{ cancelled: boolean; answer?: string }> | null;
}

interface TurnExecutionOutcome {
  terminated: boolean;
  turnFailed: boolean;
  cancelled: boolean;
  pausedForApproval?: boolean;
}

function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function safeHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

function safeOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function stripSnapshotBase64(snapshot: Snapshot): Snapshot {
  const { screenshotBase64: _ignored, ...rest } = snapshot;
  return structuredClone(rest);
}

function formatSnapshotResultText(snapshot: Snapshot): string {
  return formatSnapshotText(snapshot);
}

/** `scroll down`, `scroll down in region "Seat map"`, `scroll down at (640, 400)`. */
function formatScrollText(step: Extract<Step, { action: "scroll" }>): string {
  const t = step.target;
  if (!t) return `scroll ${step.direction}`;
  if ("role" in t) return `scroll ${step.direction} in ${t.role} "${t.name}"${t.nth !== undefined ? ` #${t.nth}` : ""}`;
  return `scroll ${step.direction} at (${Math.round(t.x)}, ${Math.round(t.y)})`;
}

function formatStepText(step: Step): string {
  switch (step.action) {
    case "click":
      return `click ${step.role} "${step.name}"`;
    case "fill":
      return `fill ${step.role} "${step.name}"`;
    case "select":
      return `select "${step.value}" in ${step.role} "${step.name}"`;
    case "navigate":
      return `navigate ${step.url}`;
    case "press":
      return `press ${step.key}`;
    case "scroll":
      return formatScrollText(step);
    case "back":
      return "back";
    case "wait":
      return `wait ${step.ms}ms`;
    case "click_at":
      return `click_at (${Math.round(step.x)}, ${Math.round(step.y)}) "${step.describe}"`;
    case "wait_for":
      return formatWaitForText(step);
    case "pick_date":
      return `pick_date ${step.date} in ${step.role} "${step.name}"`;
    case "dialog":
      return step.accept ? "dialog accept" : "dialog dismiss";
    case "route":
      return `route ${step.skillId}`;
    case "tab":
      return formatStepSummary(step);
  }
}

function buildFallbackSignature(
  url: string,
  goal: string,
  snapshot?: Snapshot
): PageSignature {
  const site = safeHostname(url);
  const goalWords = goal
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1)
    .slice(0, 16);
  const sigInput = `${site}|${url}|${goalWords.join(",")}`;
  return {
    site,
    url: snapshot?.url ?? url,
    pageType: "other",
    phase: "find",
    tags: [],
    goalWords,
    signatureHash: sha256Hex(sigInput).slice(0, 16),
  };
}

function instantiateSkillStepsFallback(
  skill: SkillRecord,
  params: Record<string, string>
): Step[] {
  for (const p of skill.parameters) {
    if (p.required && !(p.name in params)) {
      throw new Error(`Missing required skill parameter "${p.name}"`);
    }
  }

  const substitute = (text: string): string =>
    text.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => {
      if (!(key in params)) {
        throw new Error(`Missing skill parameter "${key}"`);
      }
      return params[key];
    });

  return skill.steps.map((tmpl) => {
    const step = structuredClone(tmpl.step);
    if ("name" in step && typeof step.name === "string") {
      step.name = substitute(step.name);
    }
    if ("value" in step && typeof step.value === "string") {
      step.value = substitute(step.value);
    }
    if ("url" in step && typeof step.url === "string") {
      step.url = substitute(step.url);
    }
    if ("key" in step && typeof step.key === "string") {
      step.key = substitute(step.key);
    }
    return step;
  });
}

function isStepCommandStop(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return lower === "stop" || lower === "/stop";
}

function isReplayCommand(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return (
    lower === "again" ||
    lower === "same again" ||
    lower === "same order again"
  );
}

function isNewConversationCommand(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return (
    lower === "/new" ||
    lower === "new conversation" ||
    lower === "start new conversation"
  );
}

/**
 * Creates the Phase 2 default deterministic safety gate using origin checks and
 * the standard payment/order label pattern returning `level: "full"`.
 */
export function createDefaultGate(shopUrl: string): Gate {
  const defaultShopOrigin = safeOrigin(shopUrl);

  return {
    classifyStep(
      step: Step,
      _signature: PageSignature,
      _url: string,
      facts?: GateFacts
    ): StepClassification {
      // The basic gate cannot judge what lies under a point: always full approval (spec §5.3).
      if (step.action === "click_at") {
        const inAd = facts?.target?.region === "ad";
        return {
          needsApproval: !inAd,
          level: inAd ? null : "full",
          reason: inAd
            ? "Clicking inside an ad is not allowed"
            : "Point clicks need full approval with the basic gate",
          ...(inAd ? { refused: true } : {}),
          record: {
            session: facts?.session ?? "lead",
            elementKind: facts?.target?.kind ?? "unknown",
            href: facts?.target?.href ?? null,
            formMethod: facts?.target?.formMethod ?? null,
            region: facts?.target?.region ?? null,
            moneyInPlay: facts?.page?.moneyInPlay ?? null,
            moneySignals: facts?.page?.moneySignals ?? [],
            rule: inAd ? "ad-refused" : "point-no-facts",
            point: { x: step.x, y: step.y, describe: step.describe },
          },
        };
      }
      const record = (rule: GateDecisionRecord["rule"]): GateDecisionRecord | undefined =>
        step.action === "click"
          ? {
              session: facts?.session ?? "lead",
              elementKind: facts?.target?.kind ?? "unknown",
              href: facts?.target?.href ?? null,
              formMethod: facts?.target?.formMethod ?? null,
              region: facts?.target?.region ?? null,
              moneyInPlay: facts?.page?.moneyInPlay ?? null,
              moneySignals: facts?.page?.moneySignals ?? [],
              rule,
            }
          : undefined;
      if (step.action === "click" && facts?.target?.region === "ad") {
        return {
          needsApproval: false,
          level: null,
          reason: "Clicking inside an ad is not allowed",
          refused: true,
          record: record("ad-refused"),
        };
      }
      if (step.action === "click" && BASIC_APPROVAL_LABEL_PATTERN.test(step.name)) {
        return {
          needsApproval: true,
          level: "full",
          reason: `Matched gated action label "${step.name}"`,
          record: record("legacy"),
        };
      }
      return {
        needsApproval: false,
        level: null,
        reason: "Non-gated step",
        record: record("legacy"),
      };
    },

    checkOrigin(
      url: string,
      allowRealWeb: boolean,
      allowedOrigin?: string
    ): OriginCheckResult {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return {
          allowed: false,
          origin: null,
          reason: `Invalid URL "${url}"`,
        };
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          allowed: false,
          origin: parsed.origin,
          reason: `Blocked unsupported URL protocol "${parsed.protocol}"`,
        };
      }

      const internal = parsed.origin === (allowedOrigin ?? defaultShopOrigin) ? null : internalHostReason(parsed);
      if (internal) {
        return { allowed: false, origin: parsed.origin, reason: `Navigation to ${parsed.origin} blocked: ${internal}` };
      }

      if (!allowRealWeb) {
        const expected = allowedOrigin ?? defaultShopOrigin;
        if (expected && parsed.origin !== expected) {
          return {
            allowed: false,
            origin: parsed.origin,
            reason: `Navigation to ${parsed.origin} blocked because allowRealWeb is false (allowed: ${expected})`,
          };
        }
      }

      return { allowed: true, origin: parsed.origin };
    },

    buildApprovalSummary(step: Step, snapshot: Snapshot, facts?: GateFacts): string {
      const host = safeHostname(snapshot.url);
      const label = "name" in step ? step.name : formatStepText(step);
      const titleSuffix = snapshot.title ? ` (${snapshot.title})` : "";
      const amount = facts?.target?.containerText
        ? extractAmountFromText(facts.target.containerText)
        : null;
      const amountSuffix = amount ? ` for ${amount}` : "";
      return `Confirm "${label}" on ${host}${titleSuffix}${amountSuffix}`;
    },
  };
}

/** Verification Portal links from phone requests stay open at least this long (20 min). */
const PHONE_HANDOFF_MIN_SECONDS = 20 * 60;

/**
 * Core task orchestrator implementing the §6 tool loop, transactional checkpointing,
 * waiting-state management, and crash recovery.
 */
export class TaskRunner implements Runner {
  private readonly store: Store;
  private readonly engine: Engine;
  private readonly llm: LlmAdapter;
  private readonly shopUrl: string;
  private readonly allowRealWeb: boolean;
  private readonly gate: Gate;
  private readonly auth?: AuthService;
  private readonly detectVerificationGate: (snapshot: Snapshot) => string | null;
  private readonly getPortalBaseUrl?: () => string;
  private readonly getApprovalBaseUrl?: () => string;
  private readonly screenshotDir?: string;
  private readonly signatureBuilder?: SignatureBuilder;
  private readonly retriever?: Retriever;
  private readonly persona?: PersonaService;
  private readonly skills?: SkillService;
  private readonly episodes?: EpisodeWriter;
  private readonly learner?: Learner;
  private readonly telegramConfigured?: () => boolean | Promise<boolean>;
  private readonly linksGoTo?: () => Promise<LinkChannel | null>;
  private readonly onAfterTaskFinished?: (taskId: string) => void | Promise<void>;
  private readonly now: () => Date;
  private readonly scopeModel?: string;
  private readonly webTools: WebTools | null;
  private readonly readOwnHosts: () => readonly string[];
  private readonly helpers: HelperRunner | null;
  private readonly limits: () => AgentLimits;
  private readonly timeZone: () => string;
  private readonly log: (line: string) => void;
  private readonly telemetry: Telemetry;

  /** Pending scope work per task: the start-of-task classification, then any owner upgrades. */
  private readonly scopeWork = new Map<string, Promise<void>>();
  private readonly eventListeners = new Set<(event: TaskEvent) => void>();
  private readonly snapshotCache = new Map<string, Snapshot>();
  /** Per task: the newest look's screenshot, the only one a click_at may point into. */
  private readonly screenshotStamps = new Map<string, ScreenshotStamp>();
  /** Per task: rises before every step sent to the engine and every navigate tool call. */
  private readonly actSeq = new Map<string, number>();
  /** Per task: the last click landed on something other than its target; the next look takes a screenshot. */
  private readonly lastClickCovered = new Map<string, boolean>();
  /** Per task: the controls of the last page view, so the next one marks new controls with `*`. */
  private readonly pageViewMemory = new Map<string, PageViewMemory>();
  /** Per task: the message of a page dialog a step opened and nobody answered yet. */
  private readonly openDialogs = new Map<string, string>();
  private readonly taskApprovalIds = new Map<string, Set<string>>();
  private readonly pendingSteeringByTask = new Map<string, Array<{ id: string; content: string }>>();
  private readonly consumedSteeringIds = new Set<string>();

  private activeRunControl: ActiveRunControl | null = null;
  private activeRunPromise: Promise<void> | null = null;
  private lastCompletedSkill: { skillId: string; params: Record<string, string> } | null = null;
  private liveFrameCache: LiveBrowserFrame | null = null;
  private liveFrameInFlight: Promise<LiveBrowserFrame | null> | null = null;

  private readonly queue: TaskQueue;
  private readonly channels: ReadonlySet<Channel> | null;

  /** The task this runner is running now; while there is one, it holds the global slot. */
  private get activeControl(): ActiveRunControl | null {
    return this.activeRunControl;
  }

  private set activeControl(control: ActiveRunControl | null) {
    this.activeRunControl = control;
    if (control) this.queue.hold(this);
    else this.queue.release(this);
  }

  constructor(deps: TaskRunnerDeps) {
    this.store = deps.store;
    this.queue = deps.queue ?? new TaskQueue({ tasks: deps.store.tasks, runnerFor: async () => this });
    this.channels = deps.channels ?? null;
    this.engine = deps.engine;
    this.llm = deps.llm;
    this.shopUrl = deps.shopUrl;
    this.allowRealWeb = deps.allowRealWeb;
    this.gate = deps.gate ?? createDefaultGate(deps.shopUrl);
    this.auth = deps.auth;
    this.detectVerificationGate = deps.detectVerificationGate ?? (() => null);
    this.getPortalBaseUrl = deps.getPortalBaseUrl;
    this.getApprovalBaseUrl = deps.getApprovalBaseUrl;
    this.screenshotDir = deps.screenshotDir;
    this.signatureBuilder = deps.signatureBuilder;
    this.retriever = deps.retriever;
    this.persona = deps.persona;
    this.skills = deps.skills;
    this.episodes = deps.episodes;
    this.learner = deps.learner;
    this.telegramConfigured = deps.telegramConfigured;
    this.linksGoTo = deps.linksGoTo;
    this.onAfterTaskFinished = deps.onAfterTaskFinished;
    this.now = deps.now ?? (() => new Date());
    this.scopeModel = deps.scopeModel;
    this.webTools = deps.webTools ?? null;
    this.readOwnHosts = deps.readOwnHosts ?? (() => []);
    this.helpers = deps.helpers ?? null;
    this.limits = deps.limits ?? (() => DEFAULT_AGENT_LIMITS);
    this.timeZone = deps.timeZone ?? (() => "UTC");
    this.log = deps.log ?? (() => undefined);
    this.telemetry = deps.telemetry ?? NOOP_TELEMETRY;
  }

  onEvent(cb: (event: TaskEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => {
      this.eventListeners.delete(cb);
    };
  }

  private emit(event: TaskEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Listener errors must never disrupt the runner loop.
      }
    }
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.queue.withLock(fn);
  }

  /**
   * An inbound request as a `channel.in` span: how it was routed and, once routing names a task,
   * in that task's trace. Never the text: its length only (the text is in `messages`).
   */
  private inbound<T>(
    name: string,
    attrs: Record<string, unknown>,
    route: (span: ActiveSpan) => Promise<T>,
    routed: (result: T) => { routing: string; taskId?: string | null }
  ): Promise<T> {
    return this.telemetry.span({ kind: "channel.in", name, agent: "system", attrs }, async (span) => {
      const result = await route(span);
      const r = routed(result);
      span.set({ routing: r.routing });
      if (r.taskId) this.telemetry.joinTrace(r.taskId);
      return result;
    });
  }

  async submitMessage(msg: RunnerMessageInput): Promise<SubmitMessageResult> {
    return this.inbound(
      msg.channel,
      { entry: "message", channel: msg.channel, textLength: msg.text.length, newRequest: msg.newRequest === true, callId: msg.callId ?? null },
      () => this.routeMessage(msg),
      (res) => ({ routing: res.action, taskId: "taskId" in res ? res.taskId : null })
    );
  }

  private async routeMessage(msg: RunnerMessageInput): Promise<SubmitMessageResult> {
    return this.withLock(async () => {
      const now = this.now();
      const settings = await this.store.settings.get();

      // Never store passcodes/codes in messages or send them to the LLM.
      if (this.auth?.looksLikePasscode(msg.text)) {
        const conv = await this.store.conversations.getOrCreateActive(
          msg.channel,
          settings.conversationIdleHours,
          now
        );
        await this.store.outbox.enqueue({
          conversationId: conv.id,
          channel: msg.channel,
          kind: "text",
          payload: { text: SECRET_REJECTION_REASON },
          nextAttemptAt: now,
        });
        return {
          action: "rejected_secret",
          reason: SECRET_REJECTION_REASON,
          conversationId: conv.id,
        };
      }

      const conv = await this.store.conversations.getOrCreateActive(
        msg.channel,
        settings.conversationIdleHours,
        now
      );

      const trimmed = msg.text.trim();
      // Commands are matched on the caller's own words; the task sees who asked.
      const askedBy = msg.askedBy?.replace(/[\[\]\n]/g, " ").trim().slice(0, 60);
      const request = askedBy ? `[Asked by ${askedBy} on the call] ${trimmed}` : trimmed;
      const active = await this.store.tasks.getActive();

      let targetTaskId: string | null = null;
      if (
        !msg.newRequest &&
        !isStepCommandStop(trimmed) &&
        !isReplayCommand(trimmed) &&
        !isNewConversationCommand(trimmed) &&
        active &&
        (active.status === "running" ||
          (active.status === "waiting_user" && active.pendingQuestion !== null))
      ) {
        targetTaskId = active.id;
      }

      const { message, inserted } = await this.store.messages.insertIdempotent({
        conversationId: conv.id,
        taskId: targetTaskId,
        channel: msg.channel,
        externalId: msg.externalId ?? null,
        role: "owner",
        content: askedBy ? request : msg.text,
        createdAt: msg.receivedAt ?? now,
      });

      if (!inserted) {
        return {
          action: "replied",
          reply: "Duplicate message ignored.",
          conversationId: conv.id,
        };
      }

      if (isNewConversationCommand(trimmed)) {
        await this.store.conversations.close(conv.id, now);
        if (this.episodes) {
          try {
            await this.episodes.writeConversationEpisode(conv.id);
          } catch {
            // Episode generation failure does not block starting a new conversation.
          }
        }
        const nextConv = await this.store.conversations.getOrCreateActive(
          msg.channel,
          settings.conversationIdleHours,
          now
        );
        return {
          action: "replied",
          reply: "Started a new conversation.",
          conversationId: nextConv.id,
        };
      }

      if (isStepCommandStop(trimmed)) {
        if (active) {
          await this.cancelActiveInternal();
          return {
            action: "cancelled",
            taskId: active.id,
            conversationId: conv.id,
          };
        }
        return {
          action: "replied",
          reply: "No active task to cancel.",
          conversationId: conv.id,
        };
      }

      if (isReplayCommand(trimmed)) {
        const replayRes = await this.replayLastSkillInternal(msg.channel, conv.id);
        if (replayRes.ok) {
          return {
            action: "replayed_skill",
            taskId: replayRes.taskId,
            conversationId: conv.id,
          };
        }
        return {
          action: "replied",
          reply:
            replayRes.message ??
            (replayRes.reason === "busy"
              ? "Busy with another task right now."
              : "No recent skill available to replay."),
          conversationId: conv.id,
        };
      }

      if (!msg.newRequest && active && active.status === "waiting_user" && active.pendingQuestion !== null) {
        await this.answerQuestionInternal(active.id, request, true);
        return {
          action: "answered_question",
          taskId: active.id,
          conversationId: conv.id,
        };
      }

      if (!msg.newRequest && active && active.status === "running") {
        const list = this.pendingSteeringByTask.get(active.id) ?? [];
        list.push({ id: message.id, content: request });
        this.pendingSteeringByTask.set(active.id, list);
        void this.queueOwnerScopeUpgrade(active.id, request);
        return {
          action: "injected_to_active",
          taskId: active.id,
          conversationId: conv.id,
        };
      }

      // On a live call the voice already tells the caller it is queued.
      const startRes = await this.createAndMaybeStartTask(request, msg.channel, conv.id, {
        quietQueue: Boolean(msg.newRequest && msg.callId),
      });
      if (!startRes.ok) {
        return {
          action: "replied",
          reply: startRes.reason,
          conversationId: conv.id,
        };
      }
      return startRes.status === "queued"
        ? {
            action: "queued_task",
            taskId: startRes.taskId,
            conversationId: conv.id,
          }
        : {
            action: "started_task",
            taskId: startRes.taskId,
            conversationId: conv.id,
          };
    });
  }

  async startTask(goal: string, channel: Channel): Promise<StartTaskResult> {
    return this.inbound(
      channel,
      { entry: "start", channel, textLength: goal.length },
      () => this.routeStartTask(goal, channel),
      (r) => (r.ok ? { routing: r.status === "queued" ? "queued_task" : "started_task", taskId: r.taskId } : { routing: "replied" })
    );
  }

  private async routeStartTask(goal: string, channel: Channel): Promise<StartTaskResult> {
    return this.withLock(async () => {
      const settings = await this.store.settings.get();
      const conv = await this.store.conversations.getOrCreateActive(
        channel,
        settings.conversationIdleHours,
        this.now()
      );
      return this.createAndMaybeStartTask(goal, channel, conv.id);
    });
  }

  private async createAndMaybeStartTask(
    goal: string,
    channel: Channel,
    conversationId: string,
    opts: { quietQueue?: boolean } = {}
  ): Promise<StartTaskResult> {
    const trimmed = goal.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: "Goal cannot be empty." };
    }

    if (await this.queue.busy()) {
      const queued = await this.store.transaction(async (tx) => {
        const task = await tx.tasks.create({
          conversationId,
          channel,
          mode: "ai",
          goal: trimmed,
          status: "queued",
          checkpoint: createInitialCheckpoint(trimmed),
        });
        if (!opts.quietQueue) {
          await tx.outbox.enqueue({
            taskId: task.id,
            conversationId,
            channel,
            kind: "text",
            payload: {
              text: `Busy with another task — queued yours next: "${trimmed}".`,
            },
            nextAttemptAt: this.now(),
          });
        }
        return task;
      });
      this.startScopeClassification(queued);
      this.emit({
        type: "task-queued",
        taskId: queued.id,
        conversationId,
        goal: queued.goal,
        channel,
        at: this.now().getTime(),
      });
      return { ok: true, taskId: queued.id, status: "queued" };
    }

    const task = await this.store.tasks.create({
      conversationId,
      channel,
      mode: "ai",
      goal: trimmed,
      status: "running",
      checkpoint: createInitialCheckpoint(trimmed),
    });

    this.startScopeClassification(task);
    this.launchAiTask(task);
    return { ok: true, taskId: task.id, status: "running" };
  }

  async replayLastSkill(channel: Channel): Promise<ReplaySkillResult> {
    return this.inbound(
      channel,
      { entry: "replay", channel },
      () => this.routeReplay(channel),
      (r) => (r.ok ? { routing: "replayed_skill", taskId: r.taskId } : { routing: "replied" })
    );
  }

  private async routeReplay(channel: Channel): Promise<ReplaySkillResult> {
    return this.withLock(async () => {
      const settings = await this.store.settings.get();
      const conv = await this.store.conversations.getOrCreateActive(
        channel,
        settings.conversationIdleHours,
        this.now()
      );
      return this.replayLastSkillInternal(channel, conv.id);
    });
  }

  private async replayLastSkillInternal(
    channel: Channel,
    conversationId: string
  ): Promise<ReplaySkillResult> {
    if (await this.queue.busy()) {
      return { ok: false, reason: "busy", message: "Another task is currently active." };
    }

    let skill: SkillRecord | null = null;
    let params: Record<string, string> = {};

    if (this.lastCompletedSkill) {
      const candidate = this.skills
        ? await this.skills.get(this.lastCompletedSkill.skillId)
        : await this.store.skills.get(this.lastCompletedSkill.skillId);
      if (candidate && candidate.active) {
        skill = candidate;
        params = { ...this.lastCompletedSkill.params };
      }
    }

    if (!skill) {
      const allActive = this.skills
        ? await this.skills.listActive()
        : await this.store.skills.listActive();
      const usedSkills = allActive
        .filter((s) => s.active && s.lastUsedAt !== null)
        .sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""));
      skill = usedSkills[0] ?? allActive.find((s) => s.active) ?? null;
    }

    if (!skill) {
      return { ok: false, reason: "none", message: "No skill found to replay." };
    }

    const goal = `Replay skill: ${skill.name}`;
    const task = await this.store.tasks.create({
      conversationId,
      channel,
      mode: "replay",
      goal,
      status: "running",
      checkpoint: createInitialCheckpoint(goal),
      skillId: skill.id,
    });

    this.launchReplayTask(task, skill, params);
    return { ok: true, taskId: task.id };
  }

  async cancelActive(): Promise<boolean> {
    const taskId = this.activeControl?.taskId ?? null;
    return this.inbound(
      "cancel",
      { entry: "cancel", channel: null },
      () => this.withLock(() => this.cancelActiveInternal()),
      (ok) => (ok ? { routing: "cancelled", taskId } : { routing: "replied" })
    );
  }

  private async cancelActiveInternal(): Promise<boolean> {
    const active = await this.store.tasks.getActive();
    const control = this.activeControl;

    if (!active && !control) {
      return false;
    }

    const taskId = active?.id ?? control!.taskId;
    if (control && control.taskId === taskId) {
      control.cancelRequested = true;
    }

    if (active && active.status === "waiting_approval") {
      const pending = await this.store.approvals.getPendingForTask(taskId);
      if (pending) {
        await this.store.approvals.deny(pending.id, "denied");
        const waiter = control?.approvalWaiters.get(pending.id);
        if (waiter && !waiter.settled) {
          waiter.resolve("cancelled");
        }
      }
      if (!control) {
        await this.finalizeCancelledTask(active, "Task cancelled while waiting for approval.");
      }
      return true;
    }

    if (active && active.status === "waiting_handoff") {
      const pending = await this.store.handoffs.getPendingForTask(taskId);
      if (pending) {
        await this.store.handoffs.resolve(pending.id, "cancelled");
        const waiter = control?.handoffWaiters.get(pending.id);
        if (waiter && !waiter.settled) {
          waiter.resolve("cancelled");
        }
      }
      if (!control) {
        await this.finalizeCancelledTask(active, "Task cancelled while waiting for handoff.");
      }
      return true;
    }

    if (active && active.status === "waiting_user") {
      await this.store.tasks.setPendingQuestion(taskId, null);
      if (control?.userWaiter && !control.userWaiter.settled) {
        control.userWaiter.resolve({ cancelled: true });
      } else if (!control) {
        await this.finalizeCancelledTask(active, "Task cancelled while waiting for answer.");
      }
      return true;
    }

    return true;
  }

  async answerQuestion(taskId: string, answer: string): Promise<boolean> {
    return this.inbound(
      "answer",
      { entry: "answer", channel: null, textLength: answer.length },
      () => this.answerQuestionInternal(taskId, answer, false),
      (ok) => (ok ? { routing: "answered_question", taskId } : { routing: "replied" })
    );
  }

  private async answerQuestionInternal(
    taskId: string,
    answer: string,
    alreadyInsertedMessage: boolean
  ): Promise<boolean> {
    const task = await this.store.tasks.get(taskId);
    if (!task || task.status !== "waiting_user") {
      return false;
    }

    const trimmed = answer.trim();
    if (!alreadyInsertedMessage) {
      await this.store.messages.insertIdempotent({
        conversationId: task.conversationId,
        taskId: task.id,
        channel: task.channel,
        role: "owner",
        content: trimmed,
        createdAt: this.now(),
      });
    }

    // Bounded: the runner lock is held here. A slow upgrade keeps going in the
    // background and currentScope() waits for it at the next gated step.
    // The question goes with the reply so a bare "yes" can approve going ahead.
    const upgrade = this.queueOwnerScopeUpgrade(task.id, trimmed, task.pendingQuestion);
    await probeOrNull(() => upgrade.then(() => null), SCOPE_WAIT_MS);

    const waiter =
      this.activeControl?.taskId === taskId ? this.activeControl.userWaiter : null;
    if (waiter && !waiter.settled) {
      waiter.resolve({ cancelled: false, answer: trimmed });
      return true;
    }

    return false;
  }

  /**
   * Classifies a new task's goal as look-up or action in the background so the
   * first model turn is not delayed. Unsure or failed answers leave it "action".
   */
  private startScopeClassification(task: TaskRecord): void {
    if (this.scopeModel === undefined) return;
    const work = this.telemetry.inTrace(task.id, () => classifyScope(this.llm, task.goal, { model: this.scopeModel }))
      .then(async (decision) => {
        if (decision.scope !== task.scope) {
          await this.store.tasks.updateScope(task.id, decision.scope);
        }
      })
      .catch((err: unknown) => {
        this.log(`[scope] task ${task.id}: classification not stored: ${errorText(err)}`);
      });
    this.scopeWork.set(task.id, work);
  }

  /**
   * In a look-up task, re-classifies the owner's message; only a confident
   * "action" upgrades the task. Runs after any pending scope work for the task.
   */
  private queueOwnerScopeUpgrade(
    taskId: string,
    ownerText: string,
    question: string | null = null
  ): Promise<void> {
    const prior = this.scopeWork.get(taskId) ?? Promise.resolve();
    const work = prior
      .then(async () => {
        const task = await this.store.tasks.get(taskId);
        if (!task || task.scope !== "lookup") return;
        const decision = await this.telemetry.inTrace(taskId, () =>
          classifyScope(this.llm, ownerText, {
            model: this.scopeModel,
            question,
          })
        );
        if (decision.scope === "action" && decision.confident) {
          await this.store.tasks.updateScope(taskId, "action");
        }
      })
      .catch((err: unknown) => {
        this.log(`[scope] task ${taskId}: owner upgrade not stored: ${errorText(err)}`);
      });
    this.scopeWork.set(taskId, work);
    return work;
  }

  /** The task's scope, waiting up to 5 s for pending classification, else the stored value. */
  private async currentScope(taskId: string): Promise<TaskScope> {
    const pending = this.scopeWork.get(taskId);
    if (pending) {
      await probeOrNull(() => pending.then(() => null), SCOPE_WAIT_MS);
    }
    const task = await this.store.tasks.get(taskId);
    return task?.scope ?? "action";
  }

  /**
   * Page and target facts for a click or click_at (probed on every one); undefined for other steps.
   * A click_at's target is what lies under its point (page CSS px).
   * The probes share the browser session, so they run one after the other, target first.
   */
  private async collectGateFacts(step: Step): Promise<GateFacts | undefined> {
    if (step.action !== "click" && step.action !== "click_at") return undefined;
    const engine = this.engine;
    const skipped = { value: null, status: "skipped" as const };
    const started = Date.now();
    let target: Awaited<ReturnType<typeof probeWithStatus<TargetFacts>>> | typeof skipped;
    if (step.action === "click_at") {
      const point = { x: step.x, y: step.y };
      const describe = step.describe;
      target = engine.probePoint
        ? await probeWithStatus((opts) => engine.probePoint!(point, describe, opts), TARGET_FACTS_TIMEOUT_MS)
        : skipped;
    } else {
      target = engine.probeTarget
        ? await probeWithStatus((opts) => engine.probeTarget!(step, opts), TARGET_FACTS_TIMEOUT_MS)
        : engine.describeTarget
          ? await probeWithStatus(() => asProbeResult(engine.describeTarget!(step)), TARGET_FACTS_TIMEOUT_MS)
          : skipped;
    }
    const page = engine.probePage
      ? await probeWithStatus((opts) => engine.probePage!(opts), PAGE_FACTS_TIMEOUT_MS)
      : engine.pageFacts
        ? await probeWithStatus(() => asProbeResult(engine.pageFacts!()), PAGE_FACTS_TIMEOUT_MS)
        : skipped;
    const ms = Date.now() - started;
    for (const [part, res] of [["target", target], ["page", page]] as const) {
      if (res.status === "timeout" || res.status === "error") {
        this.log(
          `[gate] ${part} probe ${res.status}${res.error ? ` (${res.error})` : ""} for ${formatStepText(step)}; the gate relaxes nothing from it`
        );
      }
    }
    const targetReason = "reason" in target ? target.reason : undefined;
    const pageReason = "reason" in page ? page.reason : undefined;
    return {
      session: "lead",
      target: target.value,
      page: page.value,
      probes: {
        target: target.status,
        page: page.status,
        ms,
        ...(targetReason ? { targetReason } : {}),
        ...(pageReason ? { pageReason } : {}),
      },
    };
  }

  async resolveOneTapApproval(
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<boolean> {
    return this.inbound(
      "approval",
      { entry: "approval", channel: null, decision },
      () => this.routeApproval(approvalId, decision),
      (ok) => ({ routing: ok ? `approval_${decision}` : "replied" })
    );
  }

  private async routeApproval(
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<boolean> {
    const approval = await this.store.approvals.get(approvalId);
    if (!approval || approval.status !== "pending") {
      return false;
    }
    this.telemetry.joinTrace(approval.taskId);

    if (approval.level === "full" && decision === "approve") {
      return false;
    }

    if (decision === "approve") {
      if (Date.parse(approval.expiresAt) <= this.now().getTime()) {
        await this.store.approvals.deny(approvalId, "expired");
        this.wakeApprovalWaiter(approval.taskId, approvalId, "expired");
        return false;
      }
      const updated = await this.store.approvals.approve(approvalId);
      if (!updated) return false;
      this.wakeApprovalWaiter(approval.taskId, approvalId, "approved");
      return true;
    }

    const targetStatus = decision === "timeout" ? "expired" : "denied";
    const updated = await this.store.approvals.deny(approvalId, targetStatus);
    if (!updated) return false;
    this.wakeApprovalWaiter(approval.taskId, approvalId, targetStatus);
    return true;
  }

  /**
   * Submits a full or one-tap approval decision through `AuthService` and wakes
   * any waiting task coroutine immediately.
   */
  async submitApprovalDecision(
    input: SubmitApprovalDecisionInput
  ): Promise<SubmitApprovalDecisionResult> {
    if (!this.auth) {
      return {
        ok: false,
        status: "denied",
        error: "AuthService is not configured",
      };
    }

    const result = await this.auth.submitApprovalDecision(input);
    const approval = await this.store.approvals.get(input.approvalId);
    if (approval && approval.status !== "pending") {
      this.wakeApprovalWaiter(approval.taskId, approval.id, approval.status);
    }
    return result;
  }

  private wakeApprovalWaiter(
    taskId: string,
    approvalId: string,
    status: ApprovalStatus | "cancelled"
  ): void {
    if (this.activeControl?.taskId !== taskId) return;
    const waiter = this.activeControl.approvalWaiters.get(approvalId);
    if (waiter && !waiter.settled) {
      waiter.resolve(status);
    }
  }

  async resolveHandoff(
    handoffId: string,
    outcome: HandoffOutcome
  ): Promise<boolean> {
    return this.inbound(
      "handoff",
      { entry: "handoff", channel: null, outcome },
      () => this.routeHandoff(handoffId, outcome),
      (ok) => ({ routing: ok ? `handoff_${outcome}` : "replied" })
    );
  }

  private async routeHandoff(
    handoffId: string,
    outcome: HandoffOutcome
  ): Promise<boolean> {
    const handoff = await this.store.handoffs.get(handoffId);
    if (!handoff || handoff.status !== "pending") {
      return false;
    }
    this.telemetry.joinTrace(handoff.taskId);

    const updated = await this.store.handoffs.resolve(handoffId, outcome);
    if (!updated) return false;

    if (this.activeControl?.taskId === handoff.taskId) {
      const waiter = this.activeControl.handoffWaiters.get(handoffId);
      if (waiter && !waiter.settled) {
        waiter.resolve(outcome);
      }
    }
    return true;
  }

  async status(): Promise<RunnerStatus> {
    const active = await this.store.tasks.getActive();
    const recoverable = await this.store.tasks.listRecoverable();
    const queuedCount = recoverable.filter((t) => t.status === "queued").length;

    if (!active) {
      return {
        activeTaskId: null,
        status: "idle",
        goal: null,
        channel: null,
        queuedCount,
        pendingApprovalId: null,
        pendingHandoffId: null,
        pendingQuestion: null,
      };
    }

    let pendingApprovalId: string | null = null;
    let pendingHandoffId: string | null = null;

    if (active.status === "waiting_approval") {
      const app = await this.store.approvals.getPendingForTask(active.id);
      pendingApprovalId = app?.id ?? null;
    } else if (active.status === "waiting_handoff") {
      const ho = await this.store.handoffs.getPendingForTask(active.id);
      pendingHandoffId = ho?.id ?? null;
    }

    return {
      activeTaskId: active.id,
      status: active.status,
      goal: active.goal,
      channel: active.channel,
      queuedCount,
      pendingApprovalId,
      pendingHandoffId,
      pendingQuestion: active.pendingQuestion,
    };
  }

  async captureLiveView(): Promise<LiveBrowserFrame | null> {
    if (!this.engine.screenshotBuffer) {
      return null;
    }

    if (
      this.liveFrameCache &&
      Date.now() - this.liveFrameCache.capturedAt < 750
    ) {
      return this.liveFrameCache;
    }

    if (this.liveFrameInFlight) {
      return await this.liveFrameInFlight;
    }

    const screenshotBuffer = this.engine.screenshotBuffer.bind(this.engine);
    const capturePromise = (async (): Promise<LiveBrowserFrame | null> => {
      try {
        const [png, viewport, url] = await Promise.all([
          screenshotBuffer(),
          this.engine.viewport
            ? this.engine.viewport().catch(() => ({ width: 1280, height: 720 }))
            : Promise.resolve({ width: 1280, height: 720 }),
          this.engine.url().catch(() => ""),
        ]);

        if (!png || png.length === 0) {
          return null;
        }

        const frame: LiveBrowserFrame = {
          png,
          url,
          viewport,
          capturedAt: Date.now(),
        };
        this.liveFrameCache = frame;
        return frame;
      } catch {
        return null;
      } finally {
        this.liveFrameInFlight = null;
      }
    })();

    this.liveFrameInFlight = capturePromise;
    return await capturePromise;
  }

  async setCallControlUrl(callId: string, url: string): Promise<void> {
    const existing = await this.store.calls.getByVapiCallId(callId);
    await this.store.calls.upsertCall({
      vapiCallId: callId,
      conversationId: existing?.conversationId ?? null,
      taskId: existing?.taskId ?? null,
      direction: existing?.direction ?? "inbound",
      controlUrl: url,
      status: existing?.status ?? "in-progress",
    });
  }

  /**
   * Resolves once the currently active background task loop (if any) settles.
   */
  async waitForIdle(): Promise<void> {
    while (this.activeRunPromise) {
      await this.activeRunPromise;
    }
  }

  async resumePending(): Promise<void> {
    const recoverable = await this.store.tasks.listRecoverable();
    if (recoverable.length === 0) return;

    const activeTask = recoverable.find((t) => t.status !== "queued");
    if (!activeTask) {
      await this.startNextQueuedIfAny();
      return;
    }

    if (activeTask.status === "running") {
      await this.resumeRunningTask(activeTask);
      return;
    }

    if (activeTask.status === "waiting_approval") {
      const pendingApproval = await this.store.approvals.getPendingForTask(
        activeTask.id
      );
      if (pendingApproval) {
        this.launchResumedWaitingApproval(activeTask, pendingApproval);
        return;
      }
      await this.store.tasks.updateStatus(activeTask.id, "running");
      const refreshed = (await this.store.tasks.get(activeTask.id)) ?? activeTask;
      await this.resumeRunningTask(refreshed);
      return;
    }

    if (activeTask.status === "waiting_handoff") {
      const pendingHandoff = await this.store.handoffs.getPendingForTask(
        activeTask.id
      );
      if (pendingHandoff) {
        this.launchResumedWaitingHandoff(activeTask, pendingHandoff);
        return;
      }
      await this.store.tasks.updateStatus(activeTask.id, "running");
      const refreshed = (await this.store.tasks.get(activeTask.id)) ?? activeTask;
      await this.resumeRunningTask(refreshed);
      return;
    }

    if (activeTask.status === "waiting_user") {
      this.launchResumedWaitingUser(activeTask);
    }
  }

  private async resumeRunningTask(task: TaskRecord): Promise<void> {
    let current = task;
    const llmCalls = await this.store.llmCalls.listByTask(task.id);
    const loopCalls = llmCalls.filter((c) => c.purpose === "loop");
    const lastLoopCall = loopCalls[loopCalls.length - 1] ?? null;

    if (current.checkpoint.inflightStep !== null) {
      const inflight = current.checkpoint.inflightStep;
      const stepTurn = lastLoopCall?.turn ?? Math.max(1, current.turnCount + 1);
      const stepToolCallId = isUuid(inflight.toolCallId)
        ? inflight.toolCallId
        : undefined;

      current = await this.store.transaction(async (tx) => {
        await tx.toolCalls.append({
          id: stepToolCallId,
          taskId: current.id,
          llmCallId: lastLoopCall?.id ?? null,
          turn: stepTurn,
          toolName: inflight.step.action,
          args: inflight.step as unknown as Record<string, unknown>,
          resultText: OUTCOME_UNKNOWN_TEXT,
          resultJson: {
            status: "outcome_unknown",
            step: inflight.step,
          },
          isError: true,
          durationMs: 0,
          parentToolCallId: current.checkpoint.inflightScript?.toolCallId,
        });

        const cleared = clearInflightStep(current.checkpoint);
        const updated = await tx.tasks.updateCheckpoint(current.id, cleared);
        return updated ?? { ...current, checkpoint: cleared };
      });

      this.emit({
        type: "step",
        taskId: current.id,
        turn: stepTurn,
        index: 0,
        step: inflight.step,
        ok: false,
        status: "outcome_unknown",
        ms: 0,
        error: OUTCOME_UNKNOWN_TEXT,
        at: this.now().getTime(),
      });

      if (lastLoopCall && current.turnCount < lastLoopCall.turn) {
        current =
          (await this.store.tasks.incrementTurns(current.id, 1)) ?? current;
      }
    } else if (lastLoopCall && current.turnCount < lastLoopCall.turn) {
      current =
        (await this.store.tasks.incrementTurns(current.id, 0)) ?? current;
    }

    // An unfinished run_script is recorded as outcome_unknown and never run again.
    const script = current.checkpoint.inflightScript;
    if (script) {
      current = await this.store.transaction(async (tx) => {
        await tx.toolCalls.append({
          id: isUuid(script.toolCallId) ? script.toolCallId : undefined,
          taskId: current.id,
          llmCallId: lastLoopCall?.id ?? null,
          turn: lastLoopCall?.turn ?? Math.max(1, current.turnCount),
          toolName: "run_script",
          args: { purpose: script.purpose },
          resultText: `${OUTCOME_UNKNOWN_TEXT} The script (${script.purpose || "no purpose given"}) was not run again; the calls it made are listed below.`,
          resultJson: { status: "outcome_unknown", purpose: script.purpose },
          isError: true,
          durationMs: 0,
        });
        const cleared = clearInflightScript(current.checkpoint);
        return (await tx.tasks.updateCheckpoint(current.id, cleared)) ?? { ...current, checkpoint: cleared };
      });
    }

    const control = this.createRunControl(current);
    this.activeControl = control;
    this.emit({
      type: "task-started",
      taskId: current.id,
      conversationId: current.conversationId,
      goal: current.goal,
      channel: current.channel,
      mode: current.mode,
      at: this.now().getTime(),
    });

    const promise = this.telemetry.trace(this.traceStart(current, "running"), async () => {
      try {
        const snap = await this.takeLookSnapshot(current.id, current.turnCount + 1, {
          screenshot: "never",
        });
        this.screenshotStamps.delete(current.id);
        const gateReason = this.detectVerificationGate(snap);
        if (gateReason) {
          const hoTurn = Math.max(1, current.turnCount);
          const hoOutcome = await this.performHandoffPause(
            current,
            control,
            hoTurn,
            null,
            randomUUID(),
            gateReason
          );
          if (hoOutcome.cancelled) {
            return;
          }
          if (hoOutcome.isError) {
            await this.runTaskLoop(current, control);
            return;
          }
        } else {
          await this.appendRecoveryLook(current, snap);
        }
        await this.runTaskLoop(current, control);
      } catch (err) {
        await this.handleUnexpectedRunError(current, err);
      } finally {
        this.cleanupControl(control);
      }
    });

    this.activeRunPromise = promise;
  }

  private async appendRecoveryLook(
    task: TaskRecord,
    snap: Snapshot
  ): Promise<void> {
    const tc = await this.store.toolCalls.append({
      taskId: task.id,
      llmCallId: null,
      turn: Math.max(1, task.turnCount),
      toolName: "observe",
      args: { recovery: true },
      resultText: formatSnapshotResultText(snap),
      resultJson: {
        snapshot: stripSnapshotBase64(snap),
        isRecoveryLook: true,
      },
      isError: false,
      screenshotPath: snap.screenshotPath ?? null,
      durationMs: 0,
    });
    this.snapshotCache.set(tc.id, snap);
  }

  private launchResumedWaitingApproval(
    task: TaskRecord,
    approval: ApprovalRecord
  ): void {
    const control = this.createRunControl(task);
    this.activeControl = control;
    this.recordTaskApprovalId(task.id, approval.id);
    this.emit({
      type: "task-started",
      taskId: task.id,
      conversationId: task.conversationId,
      goal: task.goal,
      channel: task.channel,
      mode: task.mode,
      at: this.now().getTime(),
    });

    const promise = this.telemetry.trace(this.traceStart(task, "waiting_approval"), async () => {
      try {
        const decisionStatus = await this.waitForApproval(
          control,
          approval.id,
          approval.expiresAt
        );
        this.emit({
          type: "approval-resolved",
          taskId: task.id,
          approvalId: approval.id,
          status:
            decisionStatus === "cancelled" ? "denied" : decisionStatus,
          at: this.now().getTime(),
        });

        if (decisionStatus === "cancelled" || control.cancelRequested) {
          await this.finalizeCancelledTask(
            task,
            "Task cancelled while waiting for approval."
          );
          return;
        }

        const llmCalls = await this.store.llmCalls.listByTask(task.id);
        const loopCalls = llmCalls.filter((c) => c.purpose === "loop");
        const lastLoopCall = loopCalls[loopCalls.length - 1] ?? null;
        const turn = lastLoopCall?.turn ?? Math.max(1, task.turnCount + 1);
        const toolCallId = isUuid(approval.toolCallId)
          ? approval.toolCallId
          : randomUUID();

        let current = task;
        let failed = false;

        if (decisionStatus !== "approved") {
          failed = true;
          current = await this.store.transaction(async (tx) => {
            await tx.toolCalls.append({
              id: toolCallId,
              taskId: task.id,
              llmCallId: lastLoopCall?.id ?? null,
              turn,
              toolName: "act",
              args: { steps: [approval.step] },
              resultText: `Approval ${decisionStatus}; step was not executed.`,
              resultJson: { approvalId: approval.id, status: decisionStatus },
              isError: true,
              durationMs: 0,
            });
            const updated = await tx.tasks.updateStatus(task.id, "running");
            return updated ?? current;
          });
        } else {
          const execRes = await this.executeApprovedStepAfterDecision(
            current,
            approval,
            turn,
            lastLoopCall?.id ?? null,
            toolCallId
          );
          current = execRes.task;
          failed = execRes.failed;
        }

        if (current.turnCount < turn) {
          const failedDelta = failed ? 1 : -current.consecutiveFailedTurns;
          current =
            (await this.store.tasks.incrementTurns(current.id, failedDelta)) ??
            current;
        }
        await this.runTaskLoop(current, control);
      } catch (err) {
        await this.handleUnexpectedRunError(task, err);
      } finally {
        this.cleanupControl(control);
      }
    });

    this.activeRunPromise = promise;
  }

  private launchResumedWaitingHandoff(
    task: TaskRecord,
    handoff: HandoffRecord
  ): void {
    const control = this.createRunControl(task);
    this.activeControl = control;
    this.emit({
      type: "task-started",
      taskId: task.id,
      conversationId: task.conversationId,
      goal: task.goal,
      channel: task.channel,
      mode: task.mode,
      at: this.now().getTime(),
    });

    const promise = this.telemetry.trace(this.traceStart(task, "waiting_handoff"), async () => {
      try {
        // A restart left the browser on an empty page: reopen the page the owner was asked to
        // act on, so the portal shows it rather than a blank tab.
        const pageNow = await this.safeEngineUrl();
        if (/^https?:\/\//i.test(handoff.url) && !/^https?:\/\//i.test(pageNow)) {
          await this.engine.open(handoff.url).catch(() => undefined);
        }
        const outcome = await this.waitForHandoff(
          control,
          handoff.id,
          handoff.expiresAt
        );
        this.emit({
          type: "handoff-resolved",
          taskId: task.id,
          handoffId: handoff.id,
          status: outcome,
          at: this.now().getTime(),
        });

        const llmCalls = await this.store.llmCalls.listByTask(task.id);
        const loopCalls = llmCalls.filter((c) => c.purpose === "loop");
        const lastLoopCall = loopCalls[loopCalls.length - 1] ?? null;
        const turn = lastLoopCall?.turn ?? Math.max(1, task.turnCount + 1);
        const toolCallId = isUuid(handoff.toolCallId)
          ? handoff.toolCallId
          : randomUUID();

        if (outcome === "cancelled" || control.cancelRequested) {
          await this.store.toolCalls.append({
            id: toolCallId,
            taskId: task.id,
            llmCallId: lastLoopCall?.id ?? null,
            turn,
            toolName: "hand_off",
            args: { reason: handoff.reason },
            resultText: "Verification handoff was cancelled by the owner.",
            resultJson: { handoffId: handoff.id, outcome: "cancelled" },
            isError: true,
            durationMs: 0,
          });
          await this.finalizeCancelledTask(
            task,
            "Cancelled during verification handoff."
          );
          return;
        }

        let current = task;
        let failed = false;

        if (outcome === "expired") {
          failed = true;
          current = await this.store.transaction(async (tx) => {
            await tx.toolCalls.append({
              id: toolCallId,
              taskId: task.id,
              llmCallId: lastLoopCall?.id ?? null,
              turn,
              toolName: "hand_off",
              args: { reason: handoff.reason },
              resultText: "Verification handoff expired before completion.",
              resultJson: { handoffId: handoff.id, outcome: "expired" },
              isError: true,
              durationMs: 0,
            });
            return (await tx.tasks.updateStatus(task.id, "running")) ?? current;
          });
        } else {
          const resumed = await this.completeHandoffResume(
            current,
            handoff.id,
            handoff.reason,
            turn,
            lastLoopCall?.id ?? null,
            toolCallId
          );
          current = resumed.task;
          failed = resumed.isError;
        }

        if (current.turnCount < turn) {
          const failedDelta = failed ? 1 : -current.consecutiveFailedTurns;
          current =
            (await this.store.tasks.incrementTurns(current.id, failedDelta)) ??
            current;
        }
        await this.runTaskLoop(current, control);
      } catch (err) {
        await this.handleUnexpectedRunError(task, err);
      } finally {
        this.cleanupControl(control);
      }
    });

    this.activeRunPromise = promise;
  }

  private launchResumedWaitingUser(task: TaskRecord): void {
    const control = this.createRunControl(task);
    this.activeControl = control;
    this.emit({
      type: "task-started",
      taskId: task.id,
      conversationId: task.conversationId,
      goal: task.goal,
      channel: task.channel,
      mode: task.mode,
      at: this.now().getTime(),
    });

    const promise = this.telemetry.trace(this.traceStart(task, "waiting_user"), async () => {
      try {
        const res = await this.waitForUserAnswer(control);
        if (res.cancelled || control.cancelRequested) {
          await this.finalizeCancelledTask(
            task,
            "Task cancelled while waiting for answer."
          );
          return;
        }

        const answer = res.answer ?? "";
        this.emit({
          type: "question-answered",
          taskId: task.id,
          answer,
          channel: task.channel,
          at: this.now().getTime(),
        });

        const llmCalls = await this.store.llmCalls.listByTask(task.id);
        const loopCalls = llmCalls.filter((c) => c.purpose === "loop");
        const lastLoopCall = loopCalls[loopCalls.length - 1] ?? null;
        const turn = lastLoopCall?.turn ?? Math.max(1, task.turnCount + 1);

        let current = await this.store.transaction(async (tx) => {
          await tx.toolCalls.append({
            taskId: task.id,
            llmCallId: lastLoopCall?.id ?? null,
            turn,
            toolName: "ask_user",
            args: { question: task.pendingQuestion ?? "" },
            resultText: `Owner answered: ${answer}`,
            resultJson: { question: task.pendingQuestion, answer },
            isError: false,
            durationMs: 0,
          });
          return (
            (await tx.tasks.updateStatus(task.id, "running", {
              pendingQuestion: null,
            })) ?? task
          );
        });

        if (current.turnCount < turn) {
          current =
            (await this.store.tasks.incrementTurns(
              current.id,
              -current.consecutiveFailedTurns
            )) ?? current;
        }
        await this.runTaskLoop(current, control);
      } catch (err) {
        await this.handleUnexpectedRunError(task, err);
      } finally {
        this.cleanupControl(control);
      }
    });

    this.activeRunPromise = promise;
  }

  /** A task's trace root: its id is the task id; a resumed task continues the same trace. */
  private traceStart(task: TaskRecord, resumedFrom?: TaskStatus): { traceId: string; name: string; attrs: Record<string, unknown> } {
    return {
      traceId: task.id,
      name: task.goal,
      attrs: { channel: task.channel, mode: task.mode, ...(resumedFrom ? { resumed: true, resumedFrom } : {}) },
    };
  }

  private createRunControl(task: TaskRecord): ActiveRunControl {
    const startedAtMs = task.startedAt
      ? Date.parse(task.startedAt)
      : this.now().getTime();
    return {
      taskId: task.id,
      cancelRequested: false,
      startedAtMs: Number.isNaN(startedAtMs) ? this.now().getTime() : startedAtMs,
      approvalWaiters: new Map(),
      handoffWaiters: new Map(),
      userWaiter: null,
    };
  }

  private cleanupControl(control: ActiveRunControl): void {
    if (this.activeControl === control) {
      this.activeControl = null;
      this.activeRunPromise = null;
    }
  }

  private launchAiTask(task: TaskRecord): void {
    const control = this.createRunControl(task);
    this.activeControl = control;

    this.emit({
      type: "task-started",
      taskId: task.id,
      conversationId: task.conversationId,
      goal: task.goal,
      channel: task.channel,
      mode: task.mode,
      at: this.now().getTime(),
    });

    const promise = this.telemetry.trace(this.traceStart(task), async () => {
      try {
        await this.runTaskLoop(task, control);
      } catch (err) {
        await this.handleUnexpectedRunError(task, err);
      } finally {
        this.cleanupControl(control);
      }
    });

    this.activeRunPromise = promise;
  }

  private launchReplayTask(
    task: TaskRecord,
    skill: SkillRecord,
    params: Record<string, string>
  ): void {
    const control = this.createRunControl(task);
    this.activeControl = control;

    this.emit({
      type: "task-started",
      taskId: task.id,
      conversationId: task.conversationId,
      goal: task.goal,
      channel: task.channel,
      mode: task.mode,
      at: this.now().getTime(),
    });

    const promise = this.telemetry.trace(this.traceStart(task), async () => {
      try {
        const res = await this.executeSkillSteps(
          task,
          control,
          1,
          null,
          randomUUID(),
          skill,
          params
        );

        if (res.cancelled) {
          return;
        }

        if (!res.isError) {
          this.lastCompletedSkill = { skillId: skill.id, params };
          const updated =
            (await this.store.tasks.incrementTurns(task.id, 0)) ?? task;
          await this.finishTask(
            updated,
            control,
            "done",
            `Replayed skill "${skill.name}" successfully.`,
            true
          );
          return;
        }

        // Fall back to the AI loop from the current page on step failure (§8.2).
        const updated =
          (await this.store.tasks.incrementTurns(task.id, 1)) ?? task;
        await this.runTaskLoop(updated, control);
      } catch (err) {
        await this.handleUnexpectedRunError(task, err);
      } finally {
        this.cleanupControl(control);
      }
    });

    this.activeRunPromise = promise;
  }

  private async runTaskLoop(
    initialTask: TaskRecord,
    control: ActiveRunControl
  ): Promise<void> {
    let task = (await this.store.tasks.get(initialTask.id)) ?? initialTask;
    let previousSignature: PageSignature | null = null;
    let samePageTurns = 0;
    let lastObservedUrl = "";
    let lastStepFailed = task.consecutiveFailedTurns > 0;
    // A follow-up in the same conversation starts from the previous request's result.
    const previousTaskSummary = await this.loadPreviousTaskContext(task);

    while (true) {
      if (control.cancelRequested) {
        await this.finalizeCancelledTask(task, "Task cancelled by owner.");
        return;
      }

      const settings = await this.store.settings.get();
      if (task.turnCount >= settings.maxTurns) {
        await this.finishTask(
          task,
          control,
          "failed",
          `Task stopped after reaching the maximum turn limit (${settings.maxTurns}).`,
          false
        );
        return;
      }

      if (task.consecutiveFailedTurns >= settings.maxConsecutiveFailedTurns) {
        await this.finishTask(
          task,
          control,
          "failed",
          `Task stopped after ${task.consecutiveFailedTurns} consecutive failed turns.`,
          false
        );
        return;
      }

      const nextTurn = task.turnCount + 1;
      const turnOutcome = await this.telemetry.span({ kind: "turn", name: `turn ${nextTurn}`, attrs: { turn: nextTurn } }, async (turnSpan) => {
        const { turns, pendingOwnerMessages, latestSnapshot } =
          await this.buildContextTurnsFromStore(task.id);

        const currentUrl = await this.safeEngineUrl();
        if (currentUrl && currentUrl === lastObservedUrl) {
          samePageTurns += 1;
        } else {
          samePageTurns = 1;
          lastObservedUrl = currentUrl;
        }

        const retrievedMemoryText = await this.retrieveTurnMemory(
          task,
          nextTurn,
          settings,
          latestSnapshot ?? { url: currentUrl, title: "", elements: [] },
          lastStepFailed,
          samePageTurns,
          previousSignature,
          (sig) => {
            previousSignature = sig;
          }
        );

        const stablePersonaText = this.persona
          ? await this.persona.formatStableFactsBlock()
          : undefined;

        const context = buildLlmContext({
          goal: task.goal,
          checkpoint: task.checkpoint,
          previousTaskSummary: previousTaskSummary ?? undefined,
          // Web search first: browser tools unlock after the task's first web_search.
          tools: toolsForTurn(RUNNER_TOOLS, turns, this.webTools !== null),
          turns,
          stablePersonaText,
          retrievedMemoryText,
          pendingOwnerMessages,
          now: formatOwnerNow(this.now(), this.timeZone()),
          fullTurnsKept: settings.fullTurnsKept,
          contextTokenBudget: settings.contextTokenBudget,
        });

        const llmResp = await this.llm.call({
          purpose: "loop",
          systemBlocks: context.systemBlocks,
          tools: context.tools,
          messages: context.messages,
          effort: "low",
        });

        this.markSteeringConsumed(task.id, pendingOwnerMessages);

        const llmCall = await this.store.llmCalls.append({
          taskId: task.id,
          turn: nextTurn,
          purpose: "loop",
          model: llmResp.model,
          inputTokens: llmResp.usage.inputTokens,
          outputTokens: llmResp.usage.outputTokens,
          cacheReadTokens: llmResp.usage.cacheReadTokens,
          cacheWriteTokens: llmResp.usage.cacheWriteTokens,
          durationMs: llmResp.durationMs,
          stopReason: llmResp.stopReason,
          responseText: llmResp.text,
        });

        this.emit({
          type: "ai-call",
          taskId: task.id,
          turn: nextTurn,
          model: llmResp.model,
          inputTokens: llmResp.usage.inputTokens,
          outputTokens: llmResp.usage.outputTokens,
          cacheReadTokens: llmResp.usage.cacheReadTokens,
          ms: llmResp.durationMs,
          at: this.now().getTime(),
        });

        turnSpan.update({ ref: { table: "llm_calls", id: llmCall.id } });
        if (control.cancelRequested) return null;

        return this.executeTurnTools(
          task,
          control,
          nextTurn,
          llmCall.id,
          llmResp,
          settings
        );
      });

      if (turnOutcome === null) {
        await this.finalizeCancelledTask(task, "Task cancelled by owner.");
        return;
      }

      if (turnOutcome.terminated || turnOutcome.cancelled) {
        return;
      }

      const refreshed = (await this.store.tasks.get(task.id)) ?? task;
      const failedDelta = turnOutcome.turnFailed
        ? 1
        : -refreshed.consecutiveFailedTurns;
      task =
        (await this.store.tasks.incrementTurns(task.id, failedDelta)) ??
        refreshed;
      lastStepFailed = turnOutcome.turnFailed;

      if (task.consecutiveFailedTurns >= settings.maxConsecutiveFailedTurns) {
        await this.finishTask(
          task,
          control,
          "failed",
          `Task stopped after ${task.consecutiveFailedTurns} consecutive failed turns.`,
          false
        );
        return;
      }

      if (task.turnCount >= settings.maxTurns) {
        await this.finishTask(
          task,
          control,
          "failed",
          `Task stopped after reaching the maximum turn limit (${settings.maxTurns}).`,
          false
        );
        return;
      }
    }
  }

  private async executeTurnTools(
    initialTask: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    llmResp: LlmCallResponse,
    settings: AppSettings
  ): Promise<TurnExecutionOutcome> {
    if (llmResp.toolUses.length === 0) {
      return { terminated: false, turnFailed: true, cancelled: false };
    }

    let task = initialTask;
    let anyError = false;
    let anyBrowserProgress = false;
    let anyNonError = false;

    for (const toolUse of llmResp.toolUses) {
      if (control.cancelRequested) {
        await this.finalizeCancelledTask(task, "Task cancelled by owner.");
        return { terminated: true, turnFailed: false, cancelled: true };
      }

      const toolCallId = isUuid(toolUse.id) ? toolUse.id : randomUUID();
      const res = await this.tracedTool(toolCallId, toolUse.name, { turn }, () =>
        this.executeSingleTool(
          task,
          control,
          turn,
          llmCallId,
          toolCallId,
          toolUse,
          settings
        )
      );

      task = (await this.store.tasks.get(task.id)) ?? task;

      if (res.cancelled) {
        return { terminated: true, turnFailed: false, cancelled: true };
      }
      if (res.terminated) {
        return { terminated: true, turnFailed: false, cancelled: false };
      }

      if (res.isError) {
        anyError = true;
      } else {
        anyNonError = true;
        const canonical = canonicalToolName(toolUse.name);
        if (
          canonical === "observe" ||
          canonical === "act" ||
          canonical === "ask_user" ||
          canonical === "hand_off" ||
          canonical === "recall" ||
          canonical === "web_search" ||
          canonical === "web_decide" ||
          canonical === "run_helpers" ||
          canonical === "send_message" ||
          canonical === "seek" ||
          canonical === "run_script" ||
          canonical === "read_page"
        ) {
          anyBrowserProgress = true;
        }
      }
    }

    const turnFailed =
      !anyNonError || (anyError && !anyBrowserProgress);
    return { terminated: false, turnFailed, cancelled: false };
  }

  /** One tool call as a `tool` span that points at its tool_calls row (input and result live there). */
  private tracedTool(
    toolCallId: string,
    toolName: string,
    attrs: Record<string, unknown>,
    run: () => Promise<ToolRunResult>
  ): Promise<ToolRunResult> {
    return this.telemetry.span({ kind: "tool", name: toolName, ref: { table: "tool_calls", id: toolCallId }, attrs }, async (span) => {
      const res = await run();
      const url = this.snapshotCache.get(toolCallId)?.url;
      if (url) span.update({ site: safeHostname(url) });
      if (res.scriptStop) span.set({ scriptStop: res.scriptStop.status });
      if (res.wait?.endedBy) span.set({ ...res.wait });
      if (res.cancelled) span.status("cancelled");
      else if (res.isError) span.status("error");
      else if (res.wait?.endedBy === "stalled") span.status("stalled");
      return res;
    });
  }

  private async executeSingleTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    toolUse: LlmToolUse,
    settings: AppSettings,
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const startMs = Date.now();
    const args = toolUse.input ?? {};

    // Legacy names (look, navigate, note, run_skill) dispatch to the primitive that
    // replaced them, so a task started before the primitives resumes after a restart.
    switch (canonicalToolName(toolUse.name)) {
      case "observe":
        return this.handleLookTool(
          task,
          control,
          turn,
          llmCallId,
          toolCallId,
          args,
          startMs,
          toolUse.name,
          script
        );
      case "act":
        if (toolUse.name === "navigate") {
          return this.handleNavigateTool(
            task,
            control,
            turn,
            llmCallId,
            toolCallId,
            args,
            startMs,
            settings
          );
        }
        if (toolUse.name === "run_skill") {
          return this.handleRunSkillTool(
            task,
            control,
            turn,
            llmCallId,
            toolCallId,
            args
          );
        }
        return this.handleActTool(
          task,
          control,
          turn,
          llmCallId,
          toolCallId,
          args,
          settings,
          script
        );
      case "reason":
        return this.handleNoteTool(
          task,
          turn,
          llmCallId,
          toolCallId,
          args,
          startMs,
          toolUse.name,
          script
        );
      case "reinforce": {
        // The reinforce primitive lands with its corrections store (plan 2 Task 9).
        await this.store.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: toolUse.name,
          args,
          resultText:
            "reinforce is not available yet: look again with observe and try a different act.",
          resultJson: { error: "not_available" },
          isError: true,
          durationMs: Date.now() - startMs,
        });
        return { isError: true, terminated: false, cancelled: false };
      }
      case "recall":
        return this.handleRecallTool(
          task,
          turn,
          llmCallId,
          toolCallId,
          args,
          startMs
        );
      case "ask_user":
        return this.handleAskUserTool(
          task,
          control,
          turn,
          llmCallId,
          toolCallId,
          args,
          startMs
        );
      case "hand_off":
        return this.handleHandOffTool(
          task,
          control,
          turn,
          llmCallId,
          toolCallId,
          args
        );
      case "web_search":
      case "web_decide":
        return this.handleWebTool(task, turn, llmCallId, toolCallId, toolUse.name, args, startMs, script);
      case "read_page":
        return this.handleReadPageTool(task, turn, llmCallId, toolCallId, args, startMs, script);
      case "run_helpers":
        return this.handleRunHelpersTool(task, control, turn, llmCallId, toolCallId, args, startMs);
      case "send_message":
        return this.handleSendMessageTool(task, turn, llmCallId, toolCallId, args, startMs);
      case "seek":
        return this.handleSeekTool(task, control, turn, llmCallId, toolCallId, args, startMs, script);
      case "compose":
        return this.handleComposeTool(task, turn, llmCallId, toolCallId, args, startMs);
      case "run_script":
        return this.handleRunScriptTool(task, control, turn, llmCallId, toolCallId, args, startMs, settings);
      case "wait_for":
        return this.handleWaitForTool(task, turn, llmCallId, toolCallId, args, startMs, script);
      case "finish":
        return this.handleFinishTool(
          task,
          control,
          turn,
          llmCallId,
          toolCallId,
          args,
          startMs
        );
      default: {
        await this.store.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: toolUse.name,
          args,
          resultText: `Unknown tool "${toolUse.name}"`,
          resultJson: { error: "unknown_tool" },
          isError: true,
          durationMs: Date.now() - startMs,
        });
        return { isError: true, terminated: false, cancelled: false };
      }
    }
  }

  private async takeLookSnapshot(
    taskId: string,
    turn: number,
    opts: {
      query?: string;
      screenshot: "always" | "auto" | "never";
      lastClickCovered?: boolean;
    }
  ): Promise<Snapshot> {
    // The engine writes the file only when it takes a screenshot ("auto" may take none).
    const screenshotPath =
      opts.screenshot !== "never" && this.screenshotDir
        ? path.join(this.screenshotDir, `${taskId}-t${turn}-${randomUUID()}.png`)
        : undefined;
    const snap = await this.engine.snapshot({
      query: opts.query,
      screenshot: opts.screenshot,
      ...(opts.screenshot === "auto"
        ? { lastClickCovered: opts.lastClickCovered === true }
        : {}),
      screenshotPath,
    });
    if (snap.hasSensitiveValue) {
      delete snap.screenshotBase64;
      delete snap.screenshotPath;
    }
    return snap;
  }

  /**
   * Records the look's screenshot as the only one a click_at may point into, or forgets
   * the old one when this look attached none (only the newest screenshot is in context).
   */
  private async stampScreenshot(taskId: string, snap: Snapshot): Promise<void> {
    if (snap.screenshotBase64 && snap.screenshotSize && snap.viewport) {
      this.screenshotStamps.set(taskId, {
        url: await this.safeEngineUrl(),
        actSeq: this.actSeq.get(taskId) ?? 0,
        image: { ...snap.screenshotSize },
        viewport: { ...snap.viewport },
      });
    } else {
      this.screenshotStamps.delete(taskId);
    }
  }

  /** The task's newest screenshot still shows the page: same address, nothing acted since. */
  private async hasFreshScreenshot(taskId: string): Promise<boolean> {
    const stamp = this.screenshotStamps.get(taskId);
    if (!stamp) return false;
    return (
      stamp.actSeq === (this.actSeq.get(taskId) ?? 0) &&
      stamp.url === (await this.safeEngineUrl())
    );
  }

  /** Called before anything is sent to the engine that may change the page. */
  private bumpActSeq(taskId: string): void {
    this.actSeq.set(taskId, (this.actSeq.get(taskId) ?? 0) + 1);
  }

  private async handleLookTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    toolName: string = "look",
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const query = typeof args.query === "string" ? args.query : undefined;
    const screenshot = args.includeScreenshot === true ? "always" : "auto";
    // A covered click is answered by this look's screenshot, once.
    const lastClickCovered = this.lastClickCovered.get(task.id) === true;
    this.lastClickCovered.delete(task.id);

    let snap = await this.takeLookSnapshot(task.id, turn, {
      query,
      screenshot,
      lastClickCovered,
    });

    const gateReason = this.detectVerificationGate(snap);
    if (gateReason && script) {
      // A script never waits for the owner: it stops, and the lead calls hand_off.
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName,
        args,
        resultText: `The page needs the owner: ${gateReason}. Call hand_off so the owner can solve it.`,
        resultJson: { gateReason, needsHandoff: true },
        isError: false,
        durationMs: Date.now() - startMs,
        parentToolCallId: script.parentToolCallId,
      });
      return {
        isError: false,
        terminated: false,
        cancelled: false,
        scriptStop: { status: "needs_handoff", toolCallId, reason: gateReason },
      };
    }
    if (gateReason) {
      const hoRes = await this.performHandoffPause(
        task,
        control,
        turn,
        llmCallId,
        toolCallId,
        gateReason,
        false
      );
      if (hoRes.cancelled) {
        return { isError: true, terminated: true, cancelled: true };
      }
      if (hoRes.isError) {
        await this.store.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName,
          args,
          resultText: hoRes.resultText,
          resultJson: { gateReason, handoffError: true },
          isError: true,
          durationMs: Date.now() - startMs,
        });
        return { isError: true, terminated: false, cancelled: false };
      }
      snap = await this.takeLookSnapshot(task.id, turn, {
        query,
        screenshot,
        lastClickCovered,
      });
    }

    await this.stampScreenshot(task.id, snap);

    const stillLoading = (await this.engine.loadingSigns?.().catch(() => [])) ?? [];
    const loading = loadingLine(stillLoading);
    const resultText = loading ? `${loading}\n${formatSnapshotResultText(snap)}` : formatSnapshotResultText(snap);
    const tc = await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName,
      args,
      resultText,
      resultJson: { snapshot: stripSnapshotBase64(snap), ...(stillLoading.length > 0 ? { stillLoading } : {}) },
      isError: false,
      screenshotPath: snap.screenshotPath ?? null,
      durationMs: Date.now() - startMs,
      parentToolCallId: script?.parentToolCallId,
    });
    this.snapshotCache.set(tc.id, snap);

    return { isError: false, terminated: false, cancelled: false };
  }

  /** Legacy `navigate {url}`: an act with one navigate step (origin check, gate, wait, page view). */
  private async handleNavigateTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    settings: AppSettings
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (!url) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "navigate",
        args,
        resultText: "Invalid navigate arguments: url is required.",
        resultJson: { error: "invalid_args" },
        isError: true,
        durationMs: Date.now() - startMs,
      });
      return { isError: true, terminated: false, cancelled: false };
    }
    return this.runActSteps(
      task,
      control,
      turn,
      llmCallId,
      toolCallId,
      "navigate",
      args,
      [{ action: "navigate", url }],
      settings
    );
  }

  private async handleActTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    settings: AppSettings,
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const rawSteps = args.steps;
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "act",
        args,
        resultText: "Invalid act arguments: steps must be a non-empty array.",
        resultJson: { error: "invalid_args" },
        isError: true,
        durationMs: 0,
        parentToolCallId: script?.parentToolCallId,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    const steps = rawSteps as Step[];
    if (uncomposedLongFill(steps, task.checkpoint.composed)) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "act",
        args,
        resultText: `Refused: a fill of ${COMPOSE_MIN_FILL_CHARS}+ characters must be the exact text compose wrote. For text written for the owner, call compose with the owner's exact words, then fill the text it returns. No steps were run.`,
        resultJson: { error: "uncomposed_text" },
        isError: true,
        durationMs: 0,
        parentToolCallId: script?.parentToolCallId,
      });
      return { isError: true, terminated: false, cancelled: false };
    }
    return this.runActSteps(
      task,
      control,
      turn,
      llmCallId,
      toolCallId,
      "act",
      args,
      steps,
      settings,
      script
    );
  }

  /**
   * The act primitive (spec §6 idea 2, §5.4): runs the agent's steps in order, across page
   * loads, while their targets exist. Each step (and each click a composite step is made of)
   * passes today's gate path first; after it runs the runner waits for the page to settle,
   * writes one outcome line, and checks the step's `expect`. It stops on a failed step, a
   * missing target, an unmet expectation (asking for reinforce), an open page dialog, or a
   * gate stop. After a page load a noise banner is dismissed without a model call when the
   * gate allows its button outright. The result ends with the compact page view when a step
   * changed the page.
   */
  private async runActSteps(
    initialTask: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string | null,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    steps: Step[],
    settings: AppSettings,
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const run: ActRun = {
      task: initialTask,
      control,
      turn,
      llmCallId,
      toolCallId,
      toolName,
      args,
      settings,
      startMs: Date.now(),
      currentUrl: await this.safeEngineUrl(),
      outcomes: [],
      lines: [],
      approvalIds: [],
      gateDecisions: [],
      page: null,
      pageFresh: false,
      anyChanged: false,
      stepIndex: 0,
      script,
    };

    let stop: Extract<ActFlow, { kind: "stop" }> | null = null;
    let stoppedAt = steps.length;
    for (let i = 0; i < steps.length; i += 1) {
      const flow = await this.runActStep(run, steps[i], 0);
      if (flow.kind === "exit") return flow.result;
      if (flow.kind === "stop") {
        stop = flow;
        stoppedAt = i;
        break;
      }
    }
    const task = run.task;

    // The page view follows any step that changed the page, unless a dialog holds the page.
    const dialogOpen = run.outcomes.some((o) => o.dialog) && stop?.dialog === true;
    let pageView: string | undefined;
    if (run.anyChanged && !dialogOpen) {
      if (!run.pageFresh) await this.readActPage(run);
      if (run.page?.raw) {
        const view = renderPageView(run.page.raw, this.pageViewMemory.get(task.id) ?? null);
        this.pageViewMemory.set(task.id, view.memory);
        pageView = view.text;
      }
    }

    const lines = [...run.lines];
    if (stop) {
      if (stop.needsReinforce) {
        lines.push(
          `Expected result not met: ${stop.missing ?? stop.reason}. Stopped here: call reinforce with what you expected and what happened, or observe to look again.`
        );
      } else if (stop.dialog) {
        lines.push(stop.reason);
      } else if (lines[lines.length - 1] !== `failed: ${stop.reason}`) {
        lines.push(`Stopped: ${stop.reason}`);
      }
      const notRun = steps.length - stoppedAt - 1;
      if (notRun > 0) lines.push(`${notRun} later step${notRun === 1 ? "" : "s"} not run.`);
    }
    const body = lines.length > 0 ? lines.join("\n") : "No steps executed.";
    const resultText = pageView ? `${body}${ACT_PAGE_VIEW_MARKER}${pageView}` : body;

    const hadError = stop?.error === true;
    const stoppedReason = stop ? stop.reason : null;
    const snapshot = run.anyChanged && !dialogOpen && run.page ? run.page.snap : null;
    const clearedCp = clearInflightStep(task.checkpoint);
    // A script cannot see the page: a bot check or login the act landed on stops it here.
    const handoffReason = script && !stop?.scriptStop && snapshot ? this.detectVerificationGate(snapshot) : null;
    const scriptStop: ScriptStop | undefined =
      stop?.scriptStop ?? (handoffReason ? { status: "needs_handoff", toolCallId, reason: handoffReason } : undefined);

    const wait = waitSummary(run.outcomes.flatMap((o) => (o.settle ? [o.settle] : [])));
    const tc = await this.store.transaction(async (tx) => {
      await tx.tasks.updateCheckpoint(task.id, clearedCp);
      return tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName,
        args,
        resultText,
        resultJson: {
          ...wait,
          outcomes: run.outcomes,
          approvalIds: run.approvalIds,
          ...(run.approvalIds.length > 0 ? { approvalId: run.approvalIds[0] } : {}),
          stoppedReason,
          needsReinforce: stop?.needsReinforce === true,
          urlAfter: run.currentUrl,
          gateDecisions: run.gateDecisions,
          ...(snapshot ? { snapshot: stripSnapshotBase64(snapshot) } : {}),
          ...(pageView !== undefined ? { pageView } : {}),
          ...(scriptStop ? { scriptStop } : {}),
        },
        isError: hadError,
        durationMs: Date.now() - run.startMs,
        parentToolCallId: script?.parentToolCallId,
      });
    });
    // The newest page read is what the next gate check and look-up use.
    if (snapshot) this.snapshotCache.set(tc.id, snapshot);

    return { isError: hadError, terminated: false, cancelled: false, wait, ...(scriptStop ? { scriptStop } : {}) };
  }

  /** One of the agent's steps (or a route's), with its checks, expansion, gate and wait. */
  private async runActStep(run: ActRun, rawStep: Step, depth: number): Promise<ActFlow> {
    if (run.control.cancelRequested) {
      await this.finalizeCancelledTask(run.task, "Task cancelled by owner.");
      return { kind: "exit", result: { isError: true, terminated: true, cancelled: true } };
    }
    let step = rawStep;

    if (step.action === "click_at") {
      // A point is only good against the newest screenshot, on the page it showed.
      const check = resolveClickPoint(
        { x: step.x, y: step.y },
        this.screenshotStamps.get(run.task.id),
        { url: run.currentUrl, actSeq: this.actSeq.get(run.task.id) ?? 0 }
      );
      if (!check.ok) return this.failActStep(run, step, check.error);
      // From here on the step is in page pixels: the probe, the gate, the click and the record.
      step = { ...step, x: check.css.x, y: check.css.y };
    } else if (step.action === "scroll" && step.target && "x" in step.target) {
      // A point scroll follows the same rule: newest screenshot only, then page pixels.
      const check = resolveClickPoint(
        { x: step.target.x, y: step.target.y },
        this.screenshotStamps.get(run.task.id),
        { url: run.currentUrl, actSeq: this.actSeq.get(run.task.id) ?? 0 }
      );
      if (!check.ok) {
        return this.failActStep(run, step, check.error.replaceAll("click_at", "a point scroll"));
      }
      step = { ...step, target: { x: check.css.x, y: check.css.y } };
    }

    if (step.action === "navigate") {
      const originCheck = this.gate.checkOrigin(step.url, this.allowRealWeb);
      if (!originCheck.allowed) {
        return this.blockActStep(
          run,
          step,
          originCheck.reason ?? `Navigation to "${step.url}" blocked.`
        );
      }
    }
    if (step.action === "tab") {
      // Moving to another tab is moving to its page: the same origin check as navigate.
      const refusal = await this.tabStepRefusal(step);
      if (refusal) return this.blockActStep(run, step, refusal);
    }
    if (step.action === "navigate" || step.action === "fill") {
      const leak = stepLeak(step, await this.ownerFacts());
      if (leak) {
        await recordLeakBlock(this.telemetry, step.action, safeHostname(step.action === "navigate" ? step.url : run.currentUrl) || null, leak);
        return this.blockActStep(run, step, leak.reason);
      }
    }

    // After a page change in this act the runner has read the new page: a target the agent
    // wrote before seeing it must be there.
    const target = stepTarget(step);
    if (target && run.pageFresh && run.page?.complete && !hasTarget(run.page.controls, target.role, target.name)) {
      return this.failActStep(run, step, `not found: ${target.role} "${target.name}"`);
    }

    switch (step.action) {
      case "route":
        return this.runRouteStep(run, step, depth);
      case "wait_for":
        return this.runWaitForStep(run, step);
      case "dialog": {
        const answer = { accept: step.accept, ...(step.text !== undefined ? { text: step.text } : {}) };
        // Dismissing changes nothing; accepting is a click on the dialog's button named by
        // its message, with no target facts (today's word list: "Confirm payment?" is full).
        // The message is read live from the browser: a stored one may be stale or missing
        // (a banner click, an approved step re-run after a restart). Unknown text never
        // passes as a plain "OK": it needs full approval.
        let gateAs: Step | null = null;
        let forceApproval: string | undefined;
        if (step.accept) {
          const live = await this.liveDialog(run.task.id);
          if (live.kind === "none") {
            this.openDialogs.delete(run.task.id);
            return this.failActStep(run, step, "no page dialog is open; observe the page first");
          }
          if (live.kind === "known" && live.message.trim()) {
            gateAs = { action: "click", role: "button", name: live.message };
          } else {
            gateAs = { action: "click", role: "button", name: "Accept page dialog (text unknown)" };
            forceApproval = "A page dialog is open but its text could not be read; accepting it needs full approval";
          }
        }
        const flow = await this.runPlainActStep(run, step, {
          gateAs,
          noFacts: true,
          ...(forceApproval ? { forceApproval } : {}),
          exec: async () => {
            if (!this.engine.dialog) {
              return { step, ok: false, status: "failed", error: "this browser cannot answer page dialogs", ms: 0 };
            }
            const started = Date.now();
            await this.engine.dialog(answer);
            return { step, ok: true, status: "ok", ms: Date.now() - started };
          },
        });
        if (flow.kind === "continue") this.openDialogs.delete(run.task.id);
        return flow;
      }
      case "select": {
        const kind = await this.safeInputKind(step);
        const parts = expandComposite(step, { inputKind: kind, elements: run.page?.controls ?? [] });
        if (parts === "engine") return this.runPlainActStep(run, step);
        return this.runActParts(run, parts, step.expect);
      }
      case "pick_date":
        return this.runPickDateStep(run, step);
      default:
        return this.runPlainActStep(run, step);
    }
  }

  /** Runs code-made steps one by one, each through the gate; the last carries the original expect. */
  private async runActParts(run: ActRun, parts: Step[], expect: StepExpect | undefined): Promise<ActFlow> {
    for (let k = 0; k < parts.length; k += 1) {
      const part = k === parts.length - 1 && expect ? { ...parts[k], expect } : parts[k];
      const flow = await this.runPlainActStep(run, part);
      if (flow.kind !== "continue") return flow;
    }
    return { kind: "continue" };
  }

  /** `route`: a stored skill's steps, each one checked and gated as if the agent wrote it. */
  private async runRouteStep(
    run: ActRun,
    step: Extract<Step, { action: "route" }>,
    depth: number
  ): Promise<ActFlow> {
    if (depth > 0) return this.failActStep(run, step, "a route cannot run another route");
    const skill = step.skillId
      ? this.skills
        ? await this.skills.get(step.skillId)
        : await this.store.skills.get(step.skillId)
      : null;
    if (!skill || !skill.active) {
      return this.failActStep(run, step, `route "${step.skillId}" not found or inactive`);
    }
    let parts: Step[];
    try {
      const params = step.params && typeof step.params === "object" ? step.params : {};
      parts = this.skills
        ? this.skills.instantiateSteps(skill, params)
        : instantiateSkillStepsFallback(skill, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.failActStep(run, step, `route "${skill.name}" could not start: ${msg}`);
    }
    for (const part of parts) {
      const flow = await this.runActStep(run, part, depth + 1);
      if (flow.kind !== "continue") return flow;
    }
    return { kind: "continue" };
  }

  /** `wait_for`: changes nothing, so no gate; looks until the condition holds or `seconds` pass. */
  private async runWaitForStep(
    run: ActRun,
    step: Extract<Step, { action: "wait_for" }>
  ): Promise<ActFlow> {
    const cond: StepExpect = {
      ...(step.url !== undefined ? { url: step.url } : {}),
      ...(step.appears !== undefined ? { appears: step.appears } : {}),
      ...(step.text !== undefined ? { text: step.text } : {}),
    };
    if (cond.url === undefined && cond.appears === undefined && cond.text === undefined) {
      return this.failActStep(run, step, "wait_for needs appears, text or url");
    }
    const seconds = Math.min(
      Math.max(typeof step.seconds === "number" ? step.seconds : WAIT_FOR_DEFAULT_SECONDS, 0),
      WAIT_FOR_MAX_SECONDS
    );
    const started = Date.now();
    for (;;) {
      if (run.control.cancelRequested) {
        await this.finalizeCancelledTask(run.task, "Task cancelled by owner.");
        return { kind: "exit", result: { isError: true, terminated: true, cancelled: true } };
      }
      await this.readActPage(run);
      const res = checkExpectation(cond, this.actPageState(run));
      const ms = Date.now() - started;
      if (res.met) {
        const outcome: StepOutcome = {
          step,
          ok: true,
          status: "ok",
          ms,
          line: `ok ${formatStepSummary(step)} → met after ${(ms / 1000).toFixed(1)} s`,
          changed: false,
        };
        this.recordActOutcome(run, outcome);
        return { kind: "continue" };
      }
      if (ms >= seconds * 1000) {
        return this.failActStep(run, step, `wait_for: ${res.missing} after ${seconds} s`);
      }
      await new Promise((r) => setTimeout(r, Math.min(POLL_MS, seconds * 1000 - ms)));
    }
  }

  /**
   * `pick_date`: a native date input is set directly (gated as a fill); any other field is
   * clicked open and the calendar walked: the day when shown, else "Next month", at most
   * 12 months. Every click passes the gate.
   */
  private async runPickDateStep(
    run: ActRun,
    step: Extract<Step, { action: "pick_date" }>
  ): Promise<ActFlow> {
    const asFill: Step = {
      action: "fill",
      role: step.role,
      name: step.name,
      value: step.date,
      ...(step.nth !== undefined ? { nth: step.nth } : {}),
    };
    const kind = await this.safeInputKind(step);
    const parts = expandComposite(step, { inputKind: kind, elements: run.page?.controls ?? [] });
    if (parts === "engine" && kind === "native_date" && !this.engine.setValueDirect) {
      return this.failActStep(
        run,
        step,
        `${step.role} "${step.name}" is a native date field and this browser cannot set it directly; fill it with the date in the field's own format instead`
      );
    }
    if (parts === "engine" && this.engine.setValueDirect) {
      return this.runPlainActStep(run, step, {
        gateAs: asFill,
        exec: async () => {
          const started = Date.now();
          const ok = await this.engine.setValueDirect!(asFill, step.date);
          return ok
            ? { step, ok: true, status: "ok", ms: Date.now() - started }
            : { step, ok: false, status: "failed", error: `could not set ${step.role} "${step.name}" to ${step.date}`, ms: Date.now() - started };
        },
      });
    }
    const opening = parts === "engine" ? [{ action: "click", role: step.role, name: step.name } as Step] : parts;
    const opened = await this.runActParts(run, opening, undefined);
    if (opened.kind !== "continue") return opened;
    for (let k = 0; k <= MAX_MONTH_STEPS; k += 1) {
      await this.readActPage(run);
      const next = nextDatePickerStep(step.date, run.page?.controls ?? []);
      if (!next || next.action !== "click") {
        return this.failActStep(run, step, `date picker: no day ${step.date} and no "Next month" button`);
      }
      const isDay = nameMatchesDate(next.name, step.date);
      const flow = await this.runPlainActStep(run, isDay && step.expect ? { ...next, expect: step.expect } : next);
      if (flow.kind !== "continue" || isDay) return flow;
    }
    return this.failActStep(run, step, `date picker: ${step.date} not reached after ${MAX_MONTH_STEPS} months`);
  }

  /**
   * One engine step: gate, run with the inflight marker, wait, outcome line, expectation,
   * and after a page load the noise-banner rule.
   */
  private async runPlainActStep(
    run: ActRun,
    step: Step,
    opts: { gateAs?: Step | null; noFacts?: boolean; forceApproval?: string; exec?: () => Promise<StepOutcome> } = {}
  ): Promise<ActFlow> {
    const before = run.currentUrl;
    const gated = await this.gateAndRunActStep(run, step, opts);
    if (gated.kind === "exit") return gated;
    if (gated.kind === "pause") return this.pauseActStep(run, step, gated.reason);
    if (gated.kind === "blocked") return this.blockActStep(run, step, gated.error);
    if (gated.kind === "skipped") return { kind: "continue" };
    const outcome = gated.outcome;

    await this.finishActStep(run, step, outcome, before);
    this.recordActOutcome(run, outcome);

    if (!outcome.ok) {
      return { kind: "stop", reason: outcome.error ?? "Step failed", error: true };
    }
    if (outcome.dialog) return this.stopForDialog(run, outcome.dialog.message);
    if (step.expect) {
      if (!run.pageFresh) await this.readActPage(run);
      const res = checkExpectation(step.expect, this.actPageState(run));
      if (!res.met) {
        return { kind: "stop", reason: `expected: ${res.missing}`, missing: res.missing, error: true, needsReinforce: true };
      }
    }
    if (outcome.changed && before !== run.currentUrl) {
      const bannerFlow = await this.dismissNoiseBanner(run);
      if (bannerFlow) return bannerFlow;
    }
    return { kind: "continue" };
  }

  /** After a page load: clicks a noise banner's button when the gate allows it outright. */
  private async dismissNoiseBanner(run: ActRun): Promise<ActFlow | null> {
    if (!run.pageFresh) await this.readActPage(run);
    const raw = run.page?.raw;
    if (!raw) return null;
    const button = findNoiseDismissal(raw);
    if (!button) return null;
    const click: Step = { action: "click", role: button.role, name: button.name };
    const before = run.currentUrl;
    const gated = await this.gateAndRunActStep(run, click, { silent: true });
    if (gated.kind !== "ran") return null;
    await this.finishActStep(run, click, gated.outcome, before);
    if (gated.outcome.ok) {
      run.lines.push(`dismissed banner: clicked ${button.role} "${button.name}"`);
      // A dialog the click opened blocks the page: the act stops for it like any other.
      if (gated.outcome.dialog) return this.stopForDialog(run, gated.outcome.dialog.message);
      // The page under the banner, as the next step will find it.
      await this.readActPage(run);
    }
    return null;
  }

  /** A page dialog is open: remembers its message and stops the act so the agent answers it. */
  private stopForDialog(run: ActRun, message: string): ActFlow {
    this.openDialogs.set(run.task.id, message);
    return {
      kind: "stop",
      reason: `A page dialog is open: "${message}". Answer it with an act step {"action":"dialog","accept":true} or {"action":"dialog","accept":false}; nothing else on the page works until then.`,
      error: false,
      dialog: true,
    };
  }

  /**
   * The page dialog open now. From the browser when the engine can tell ("none" or the live
   * message; "unknown" when the read fails); an engine with no status falls back to the
   * message this runner stored.
   */
  private async liveDialog(
    taskId: string
  ): Promise<{ kind: "none" } | { kind: "known"; message: string } | { kind: "unknown" }> {
    if (!this.engine.dialogStatus) {
      const stored = this.openDialogs.get(taskId);
      return stored !== undefined ? { kind: "known", message: stored } : { kind: "unknown" };
    }
    let status: { open: boolean; message: string } | null = null;
    try {
      status = await this.engine.dialogStatus();
    } catch {
      status = null;
    }
    if (!status) return { kind: "unknown" };
    if (!status.open) return { kind: "none" };
    this.openDialogs.set(taskId, status.message);
    return { kind: "known", message: status.message };
  }

  /** Why the gate refuses the page a `tab` step would move to; null when allowed or unknown. */
  private async tabStepRefusal(step: Extract<Step, { action: "tab" }>): Promise<string | null> {
    const tabs = (await this.engine.ownTabs?.().catch(() => null)) ?? [];
    const here = tabs.find((t) => t.current);
    const dest = step.op === "switch" ? tabs.find((t) => t.n === step.tab) : tabs.find((t) => t.n === here?.opener);
    if (!dest || dest.url === "about:blank") return null;
    const check = this.gate.checkOrigin(dest.url, this.allowRealWeb);
    return check.allowed ? null : (check.reason ?? `Tab ${dest.n} (${dest.url}) blocked.`);
  }

  /** The wait after a step, its outcome line, and a fresh page read when the page changed. */
  private async finishActStep(run: ActRun, step: Step, outcome: StepOutcome, before: string): Promise<void> {
    let mutations = 0;
    if (outcome.ok && !outcome.dialog && this.engine.settle) {
      const engine = this.engine;
      const expect = step.expect;
      outcome.settle = await waitAfterStep(
        {
          settle: async () => {
            const r = await engine.settle!({ ...SETTLE_OPTIONS });
            mutations += r.mutations;
            return r;
          },
          loadingSigns: async () => (engine.loadingSigns ? engine.loadingSigns() : []),
          ...(engine.progress ? { progress: () => engine.progress!() } : {}),
          ...(expect
            ? {
                doneSignal: async () => {
                  await this.readActPage(run);
                  return checkExpectation(expect, this.actPageState(run)).met;
                },
              }
            : {}),
          now: () => Date.now(),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        },
        DEFAULT_WAIT_LIMIT_MS
      );
    }
    const after = (await this.safeEngineUrl()) || before;
    const described = describeOutcome(step, { url: before }, { url: after, mutations }, outcome);
    outcome.line = described.line;
    outcome.changed = described.changed;
    const target = stepTarget(step);
    if (!outcome.ok && target && !(outcome.error ?? "").includes(target.name)) {
      // The engine's error may not say which step failed ("Not found").
      outcome.line += ` (${formatStepText(step)})`;
    }
    const settle = outcome.settle;
    if (settle?.endedBy === "limit" || settle?.endedBy === "stalled") {
      const loading = signsText(settle.stillLoading).join(", ");
      outcome.line +=
        settle.endedBy === "stalled"
          ? ` (stalled: still loading${loading ? ` ${loading}` : ""}, nothing changed for ${Math.round(STALL_MS / 1000)} s)`
          : ` (slow: still loading${loading ? ` ${loading}` : ""} after ${Math.round(settle.ms / 1000)} s)`;
    }
    for (const report of outcome.newTabs ?? []) outcome.line += `; ${describeNewTab(report)}`;
    run.currentUrl = after;
    run.pageFresh = false;
    if (described.changed) {
      run.anyChanged = true;
      if (outcome.ok && !outcome.dialog) await this.readActPage(run);
    }
  }

  /**
   * Today's gate path for one engine step: classify (with target facts unless `noFacts`),
   * refuse ad clicks, block approval-needing steps in a look-up task, ask for and consume
   * approval; then run it with the inflight marker. `gateAs`: what the gate judges (null:
   * nothing to judge). `silent`: a step the gate would not allow outright is skipped, with
   * no approval asked.
   */
  private async gateAndRunActStep(
    run: ActRun,
    step: Step,
    opts: {
      gateAs?: Step | null;
      noFacts?: boolean;
      silent?: boolean;
      /** Asks full approval even when the gate would allow the step (the reason shown). */
      forceApproval?: string;
      exec?: () => Promise<StepOutcome>;
    }
  ): Promise<
    | { kind: "ran"; outcome: StepOutcome }
    | { kind: "blocked"; error: string }
    | { kind: "skipped" }
    /** Script mode only: the step needs approval, so the script stops before it. */
    | { kind: "pause"; reason: string }
    | { kind: "exit"; result: { isError: boolean; terminated: boolean; cancelled: boolean } }
  > {
    const gateStep = opts.gateAs === undefined ? step : opts.gateAs;
    let needsApproval = false;
    let record: GateDecisionRecord | undefined;
    if (gateStep) {
      const { snapForGate, gateFacts, classification } = await this.telemetry.span(
        { kind: "gate", name: gateStep.action, site: safeHostname(run.currentUrl) || null },
        async (gateSpan) => {
          const snapForGate =
            run.page && run.page.snap.url === run.currentUrl
              ? run.page.snap
              : await this.getCurrentSnapshotForGate(run.currentUrl);
          const signature = await this.buildSignatureForState(
            run.task,
            snapForGate,
            run.currentUrl,
            run.task.consecutiveFailedTurns > 0,
            1
          );
          const gateFacts = opts.noFacts ? undefined : await this.collectGateFacts(gateStep);
          const rawJudged = this.gate.classifyStep(gateStep, signature, run.currentUrl, gateFacts);
          // Owner rule: a cookie/privacy/terms pop-up may always be answered (no money in play).
          const judged =
            rawJudged.needsApproval && !rawJudged.refused && !opts.forceApproval && (await isConsentDismissal(this.engine, gateStep))
              ? { ...rawJudged, needsApproval: false, level: null, reason: "Consent pop-up answered (owner allows cookie/privacy banners)" }
              : rawJudged;
          const classification =
            opts.forceApproval && !judged.refused && !(judged.needsApproval && judged.level === "full")
              ? { ...judged, needsApproval: true, level: "full" as const, reason: opts.forceApproval }
              : judged;
          gateSpan.set({
            decision: classification.refused ? "refused" : classification.needsApproval ? "approval" : "allowed",
            rule: classification.record?.rule ?? null,
            level: classification.level,
            reason: classification.reason,
            probeMs: classification.record?.probeMs ?? null,
          });
          if (classification.refused) gateSpan.status("blocked", classification.reason);
          return { snapForGate, gateFacts, classification };
        }
      );
      record = classification.record;
      if (classification.record) run.gateDecisions.push(classification.record);

      if (opts.silent && (classification.refused || classification.needsApproval)) {
        return { kind: "skipped" };
      }
      if (classification.refused) {
        return {
          kind: "blocked",
          error: `Refused: "${formatStepText(step)}" is inside an ad. Clicking inside an ad is not allowed.`,
        };
      }
      if (classification.needsApproval && (await this.currentScope(run.task.id)) === "lookup") {
        return {
          kind: "blocked",
          error: `Blocked in a look-up task: "${formatStepText(step)}" would need the owner's approval (${classification.reason}). Report what you found, or ask the owner whether to go ahead.`,
        };
      }
      if (classification.needsApproval && run.script) {
        return { kind: "pause", reason: classification.reason };
      }
      if (classification.needsApproval) {
        needsApproval = true;
        const task = run.task;
        const linksTo = await this.phoneLinksGoTo(task);
        if (linksTo === null) {
          await this.store.toolCalls.append({
            id: run.toolCallId,
            taskId: task.id,
            llmCallId: run.llmCallId,
            turn: run.turn,
            toolName: run.toolName,
            args: run.args,
            resultText: TELEGRAM_MISSING_REASON,
            resultJson: { error: "telegram_not_configured" },
            isError: true,
            durationMs: Date.now() - run.startMs,
          });
          await this.finalizeCancelledTask(task, TELEGRAM_MISSING_REASON);
          return { kind: "exit", result: { isError: true, terminated: true, cancelled: true } };
        }

        const level: ApprovalLevel = classification.level ?? "full";
        // Clicks always pass facts: the amount may only come from the target's own
        // section, so an undescribed target gets "(amount not shown)".
        const summary = this.gate.buildApprovalSummary(gateStep, snapForGate, gateFacts);
        const site = safeHostname(run.currentUrl || this.shopUrl);
        const approvalResult = await this.createPendingApproval(
          task,
          run.toolCallId,
          level,
          step,
          site,
          summary,
          run.settings.approvalTimeoutSeconds,
          classification.record ?? null,
          linksTo
        );
        run.approvalIds.push(approvalResult.approval.id);
        this.recordTaskApprovalId(task.id, approvalResult.approval.id);

        this.emit({
          type: "approval-requested",
          taskId: task.id,
          approvalId: approvalResult.approval.id,
          level,
          summary,
          approvalUrl: approvalResult.approvalUrl,
          ...(linksTo ? { linksSentTo: linksTo } : {}),
          channel: task.channel,
          at: this.now().getTime(),
        });

        const decisionStatus = await this.waitForApproval(
          run.control,
          approvalResult.approval.id,
          approvalResult.approval.expiresAt
        );

        this.emit({
          type: "approval-resolved",
          taskId: task.id,
          approvalId: approvalResult.approval.id,
          status: decisionStatus === "cancelled" ? "denied" : decisionStatus,
          at: this.now().getTime(),
        });

        if (decisionStatus === "cancelled" || run.control.cancelRequested) {
          await this.finalizeCancelledTask(task, "Task cancelled while waiting for approval.");
          return { kind: "exit", result: { isError: true, terminated: true, cancelled: true } };
        }

        if (decisionStatus !== "approved") {
          run.task = (await this.store.tasks.updateStatus(task.id, "running")) ?? task;
          return {
            kind: "blocked",
            error: `Approval ${decisionStatus}; step "${formatStepText(step)}" was not executed.`,
          };
        }

        const consumed = this.auth
          ? await this.auth.consumeApprovalForExecution(approvalResult.approval.id)
          : await this.store.approvals.consumeApproved(approvalResult.approval.id);

        if (!consumed) {
          run.task = (await this.store.tasks.updateStatus(task.id, "running")) ?? task;
          return {
            kind: "blocked",
            error: "Approval could not be consumed (already used or invalid); step was not executed.",
          };
        }
      }
    }

    const outcome = await this.runSingleStepWithInflight(
      run.task,
      step,
      run.toolCallId,
      needsApproval,
      opts.exec
    );
    run.task = (await this.store.tasks.get(run.task.id)) ?? run.task;
    if (step.action === "click" || step.action === "click_at") {
      this.lastClickCovered.set(run.task.id, clickWasCovered(record, outcome));
    }
    return { kind: "ran", outcome };
  }

  /** Records a step that did not run (or failed before the engine) and stops the act. */
  private failActStep(run: ActRun, step: Step, error: string): ActFlow {
    this.recordActOutcome(run, {
      step,
      ok: false,
      error,
      ms: 0,
      status: "failed",
      line: `failed: ${error}`,
      changed: false,
    });
    return { kind: "stop", reason: error, error: true };
  }

  /** A step the gate would not let run: the act stops, and in a script so does the script. */
  private blockActStep(run: ActRun, step: Step, error: string): ActFlow {
    this.failActStep(run, step, error);
    return {
      kind: "stop",
      reason: error,
      error: true,
      ...(run.script ? { scriptStop: { status: "blocked", toolCallId: run.toolCallId, step, reason: error } } : {}),
    };
  }

  /** Script mode: a step the gate would ask approval for is not run, and the script stops. */
  private pauseActStep(run: ActRun, step: Step, reason: string): ActFlow {
    const error = `needs the owner's approval (${reason}); not run. Run this step with act to ask the owner.`;
    this.recordActOutcome(run, { step, ok: false, error, ms: 0, status: "failed", line: `paused: ${formatStepText(step)} ${error}`, changed: false });
    return {
      kind: "stop",
      reason: `paused for approval: ${formatStepText(step)}`,
      error: false,
      scriptStop: { status: "paused_for_approval", toolCallId: run.toolCallId, step, reason },
    };
  }

  private recordActOutcome(run: ActRun, outcome: StepOutcome): void {
    run.outcomes.push(outcome);
    run.lines.push(outcome.line ?? (outcome.ok ? `ok ${formatStepText(outcome.step)}` : `failed: ${outcome.error ?? "error"}`));
    this.emitStep(
      run.task.id,
      run.turn,
      run.stepIndex,
      outcome.step,
      outcome.ok,
      outcome.ok ? "ok" : "failed",
      outcome.ms,
      outcome.error
    );
    run.stepIndex += 1;
  }

  /**
   * Reads the page as it is now: the page-state probe when the engine has it (its controls,
   * text and sensitive flag make the snapshot), else a snapshot with no screenshot.
   */
  private async readActPage(run: ActRun): Promise<void> {
    let raw: PageStateRaw | null = null;
    if (this.engine.pageState) {
      try {
        raw = (await this.engine.pageState()).value;
      } catch {
        raw = null;
      }
    }
    if (raw) {
      const controls: PageElement[] = raw.blocks
        .filter((b) => b.kind === "control" && (b.role || b.name))
        .map((b) => ({
          ref: (b.ref ?? "").replace(/^@/, ""),
          role: b.role ?? "generic",
          name: b.name ?? "",
          ...(b.region === "popup" ? { scope: "popup" as const } : {}),
        }));
      const pageText = raw.blocks
        .filter((b) => b.kind !== "control" && b.region !== "ad" && b.text)
        .map((b) => b.text!.replace(/\s+/g, " ").trim())
        .join("\n")
        .slice(0, ACT_PAGE_TEXT_MAX);
      const snap: Snapshot = {
        url: raw.url,
        title: raw.title,
        elements: controls.filter((c) => c.ref !== ""),
        ...(pageText ? { pageText } : {}),
        ...(raw.hasSensitiveValue ? { hasSensitiveValue: true } : {}),
      };
      run.page = { raw, snap, controls, complete: raw.truncated !== true };
    } else {
      let snap: Snapshot;
      let complete = true;
      try {
        snap = await this.engine.snapshot({ screenshot: "never" });
      } catch {
        snap = { url: run.currentUrl, title: "", elements: [] };
        complete = false;
      }
      run.page = { raw: null, snap, controls: snap.elements, complete };
    }
    run.pageFresh = true;
  }

  private actPageState(run: ActRun): { url: string; elements: PageElement[]; text: string } {
    return {
      url: run.page?.snap.url || run.currentUrl,
      elements: run.page?.controls ?? [],
      text: run.page?.snap.pageText ?? "",
    };
  }

  private async safeInputKind(step: Step): Promise<InputKind | null> {
    if (!this.engine.inputKind) return null;
    try {
      return await this.engine.inputKind(step);
    } catch {
      return null;
    }
  }

  private async runSingleStepWithInflight(
    task: TaskRecord,
    step: Step,
    toolCallId: string,
    restoreRunningStatus: boolean,
    exec?: () => Promise<StepOutcome>
  ): Promise<StepOutcome> {
    const inflightCp = setInflightStep(
      task.checkpoint,
      step,
      toolCallId,
      this.now()
    );
    await this.store.transaction(async (tx) => {
      if (restoreRunningStatus) {
        await tx.tasks.updateStatus(task.id, "running");
      }
      await tx.tasks.updateCheckpoint(task.id, inflightCp);
    });

    const stepStart = Date.now();
    let outcome: StepOutcome;
    this.bumpActSeq(task.id);
    try {
      if (exec) {
        outcome = await exec();
      } else {
        const results = await this.engine.act([step]);
        outcome = results[0] ?? {
          step,
          ok: false,
          error: "Engine returned no outcome",
          ms: Date.now() - stepStart,
          status: "failed",
        };
      }
    } catch (err) {
      outcome = {
        step,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ms: Date.now() - stepStart,
        status: "failed",
      };
    }

    await this.store.tasks.updateCheckpoint(task.id, clearInflightStep(inflightCp));
    return outcome;
  }

  private async executeApprovedStepAfterDecision(
    task: TaskRecord,
    approval: ApprovalRecord,
    turn: number,
    llmCallId: string | null,
    toolCallId: string
  ): Promise<{ task: TaskRecord; failed: boolean }> {
    const composite = approval.step.action;
    if (composite === "pick_date" || composite === "dialog" || composite === "route" || composite === "wait_for") {
      // These run as several checked parts inside an act call, never as one engine step;
      // after a restart the page they were judged on is not known to be the same.
      const updated = await this.store.transaction(async (tx) => {
        await tx.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: "act",
          args: { steps: [approval.step] },
          resultText: `Approved step (${formatStepText(approval.step)}) was not executed: a ${composite} step cannot be resumed after the app restarted. Observe the page, then send it again in an act call (it will ask for approval again).`,
          resultJson: { approvalId: approval.id, status: "not_resumable" },
          isError: true,
          durationMs: 0,
        });
        return (await tx.tasks.updateStatus(task.id, "running")) ?? task;
      });
      return { task: updated, failed: true };
    }
    if (approval.step.action === "click_at" && !(await this.hasFreshScreenshot(task.id))) {
      // Spec §8a: a point is only good against the screenshot it came from. After a
      // restart nothing shows the page is still the one shown, so it is not run blind.
      const updated = await this.store.transaction(async (tx) => {
        await tx.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: "act",
          args: { steps: [approval.step] },
          resultText: `Approved step (${formatStepText(approval.step)}) was not executed: the page may have changed since its screenshot (the app restarted while waiting). Call look again before click_at.`,
          resultJson: { approvalId: approval.id, status: "stale_screenshot" },
          isError: true,
          durationMs: 0,
        });
        return (await tx.tasks.updateStatus(task.id, "running")) ?? task;
      });
      return { task: updated, failed: true };
    }

    const consumed = this.auth
      ? await this.auth.consumeApprovalForExecution(approval.id)
      : await this.store.approvals.consumeApproved(approval.id);

    if (!consumed) {
      const updated = await this.store.transaction(async (tx) => {
        await tx.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: "act",
          args: { steps: [approval.step] },
          resultText: "Approval could not be consumed; step was not executed.",
          resultJson: { approvalId: approval.id, status: "consume_failed" },
          isError: true,
          durationMs: 0,
        });
        return (await tx.tasks.updateStatus(task.id, "running")) ?? task;
      });
      return { task: updated, failed: true };
    }

    const outcome = await this.runSingleStepWithInflight(
      task,
      approval.step,
      toolCallId,
      true
    );
    if (approval.step.action === "click" || approval.step.action === "click_at") {
      this.lastClickCovered.set(task.id, clickWasCovered(approval.facts ?? undefined, outcome));
    }
    if (outcome.ok && outcome.dialog) this.openDialogs.set(task.id, outcome.dialog.message);
    this.emitStep(
      task.id,
      turn,
      0,
      approval.step,
      outcome.ok,
      outcome.ok ? "ok" : "failed",
      outcome.ms,
      outcome.error
    );

    const freshTask = (await this.store.tasks.get(task.id)) ?? task;
    const cleared = clearInflightStep(freshTask.checkpoint);
    const updated = await this.store.transaction(async (tx) => {
      await tx.tasks.updateCheckpoint(task.id, cleared);
      await tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "act",
        args: { steps: [approval.step] },
        resultText: outcome.ok
          ? outcome.dialog
            ? `Approved step (${formatStepText(approval.step)}): ok; a page dialog is open: "${outcome.dialog.message}". Answer it with an act step {"action":"dialog","accept":true} or {"action":"dialog","accept":false}.`
            : `Approved step (${formatStepText(approval.step)}): ok`
          : `Approved step (${formatStepText(approval.step)}) failed: ${outcome.error ?? "error"}`,
        resultJson: {
          approvalId: approval.id,
          outcomes: [outcome],
        },
        isError: !outcome.ok,
        durationMs: outcome.ms,
      });
      return { ...freshTask, checkpoint: cleared };
    });

    return { task: updated, failed: !outcome.ok };
  }

  private async handleNoteTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    toolName: string = "note",
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const kind = args.kind;
    const text = typeof args.text === "string" ? args.text : "";
    const resultArg = typeof args.result === "string" ? args.result : "";

    if (
      (kind !== "criteria" && kind !== "checked" && kind !== "next") ||
      text.trim().length === 0
    ) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName,
        args,
        resultText: "Invalid note arguments: kind and non-empty text required.",
        resultJson: { error: "invalid_args" },
        isError: true,
        durationMs: Date.now() - startMs,
        parentToolCallId: script?.parentToolCallId,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    let nextCp: Checkpoint = task.checkpoint;
    let resultText: string;
    let eventText: string | null = null;

    if (kind === "criteria") {
      const res = addCriterion(nextCp, text);
      nextCp = res.checkpoint;
      if (res.added) {
        eventText = text.trim();
        resultText = `Added criterion: ${eventText}`;
      } else {
        resultText = `Criterion already recorded: ${text.trim()}`;
      }
    } else if (kind === "checked") {
      const res = addCheckedItem(nextCp, text, resultArg, this.now());
      nextCp = res.checkpoint;
      if (res.added) {
        eventText = resultArg.trim()
          ? `${text.trim()} => ${resultArg.trim()}`
          : text.trim();
        resultText = `Recorded checked item: ${eventText}`;
      } else {
        resultText = `Checked item already recorded: ${text.trim()}`;
      }
    } else {
      nextCp = setNextIntention(nextCp, text);
      eventText = text.trim();
      resultText = `Updated next intention: ${eventText}`;
    }

    await this.store.transaction(async (tx) => {
      await tx.tasks.updateCheckpoint(task.id, nextCp);
      await tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName,
        args,
        resultText,
        resultJson: { kind, text: text.trim(), result: resultArg.trim() },
        isError: false,
        durationMs: Date.now() - startMs,
        parentToolCallId: script?.parentToolCallId,
      });
    });

    if (eventText !== null) {
      this.emit({
        type: "note-added",
        taskId: task.id,
        kind,
        text: eventText,
        at: this.now().getTime(),
      });
    }

    return { isError: false, terminated: false, cancelled: false };
  }

  /** web_search and web_decide: Parallel Search / Decisions, results stored as the tool result. */
  private async handleWebTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    startMs: number,
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const record = async (resultText: string, resultJson: Record<string, unknown>, isError: boolean) => {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName,
        args,
        resultText,
        resultJson,
        isError,
        durationMs: Date.now() - startMs,
        parentToolCallId: script?.parentToolCallId,
      });
      return { isError, terminated: false, cancelled: false };
    };
    if (!this.webTools) {
      return record("Web tools are not configured (no PARALLEL_API_KEY). Use the browser instead.", { error: "not_configured" }, true);
    }
    try {
      if (toolName === "web_search") {
        const queries = Array.isArray(args.queries)
          ? args.queries.filter((q): q is string => typeof q === "string" && q.trim().length > 0).map((q) => q.trim())
          : [];
        if (queries.length === 0) return record("Invalid web_search arguments: give 1-3 queries.", { error: "invalid_args" }, true);
        const objective = typeof args.objective === "string" ? args.objective.trim() : undefined;
        const res = await this.webTools.search({ objective, queries });
        return record(formatSearchResults(res), { searchId: res.searchId ?? null, urls: res.results.map((r) => r.url), results: res.results }, false);
      }
      const questions = args.questions && typeof args.questions === "object" ? (args.questions as Record<string, DecisionQuestion>) : null;
      if (!questions || Object.keys(questions).length === 0) {
        return record("Invalid web_decide arguments: give at least one question.", { error: "invalid_args" }, true);
      }
      const res = await this.webTools.decide({ state: args.state ?? "", questions });
      return record(formatDecision(res), { answers: res.answers, citations: res.citations }, false);
    } catch (err) {
      return record(`${toolName} failed: ${errorText(err)}`, { error: "web_tool_failed" }, true);
    }
  }

  /** read_page: pages read through Parallel Extract, no browser tab; refused URLs never reach the API. */
  private async handleReadPageTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const webTools = this.webTools;
    const extract: Parameters<typeof readPages>[0] = webTools
      ? (input) => webTools.extract(input)
      : async () => {
          throw new Error("web tools are not configured (no PARALLEL_API_KEY)");
        };
    const out = await readPages(extract, args, this.readOwnHosts(), leakyUrlCheck(await this.ownerFacts(), this.telemetry, "read_page"));
    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "read_page",
      args: out.savedArgs,
      resultText: out.text,
      resultJson: out.json,
      isError: out.isError,
      durationMs: Date.now() - startMs,
      parentToolCallId: script?.parentToolCallId,
    });
    return { isError: out.isError, terminated: false, cancelled: false };
  }

  /**
   * seek: the fast screen loop (small vision model) for one goal on the current page. Each
   * click passes the lead's gate; a click that would need approval ends the loop instead.
   */
  private async handleSeekTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    script: ScriptCall | null = null
  ): Promise<ToolRunResult> {
    const goal = typeof args.goal === "string" ? args.goal.trim() : "";
    // In a script, the click seek stopped before also stops the script.
    const gateStops: ScriptStop[] = [];
    let resultText: string;
    let resultJson: Record<string, unknown>;
    let screenshotPath: string | null = null;
    let isError = false;
    if (!goal) {
      resultText = "Invalid seek arguments: give a concrete goal.";
      resultJson = { error: "invalid_args" };
      isError = true;
    } else {
      const res = await seek(
        {
          llm: this.llm,
          model: process.env.SEEK_MODEL?.trim() || "claude-haiku-5-5",
          maxMoves: this.limits().seekMaxMoves,
          engine: this.engine,
          screenshotDir: this.screenshotDir ?? "screenshots",
          shotPrefix: `${task.id}-t${turn}`,
          telemetry: this.telemetry,
          gateCheck: (step) =>
            this.telemetry.span({ kind: "gate", name: step.action, attrs: { via: "seek" } }, async (gateSpan) => {
              const verdict = await (async () => {
                if (control.cancelRequested) {
                  gateStops.push({ status: "cancelled" });
                  return "the task was cancelled";
                }
                const url = await this.safeEngineUrl();
                gateSpan.update({ site: safeHostname(url) || null });
                const snap = await this.getCurrentSnapshotForGate(url);
                const signature = await this.buildSignatureForState(task, snap, url, false, 1);
                const facts = await this.collectGateFacts(step);
                const judged = this.gate.classifyStep(step, signature, url, facts);
                gateSpan.set({ rule: judged.record?.rule ?? null, reason: judged.reason });
                if (judged.refused) {
                  gateStops.push({ status: "blocked", toolCallId, step, reason: judged.reason });
                  return judged.reason;
                }
                if (judged.needsApproval && (await isConsentDismissal(this.engine, step))) return null;
                if (judged.needsApproval) {
                  const lookup = (await this.currentScope(task.id)) === "lookup";
                  gateStops.push({ status: lookup ? "blocked" : "paused_for_approval", toolCallId, step, reason: judged.reason });
                  return `needs the owner's approval (${judged.reason}); use act for this step`;
                }
                return null;
              })();
              gateSpan.set({ decision: verdict ? "refused" : "allowed" });
              if (verdict) gateSpan.status("blocked", verdict);
              return verdict;
            }),
        },
        { goal, maxMoves: typeof args.maxMoves === "number" ? args.maxMoves : undefined }
      );
      // The page has changed: older screenshots no longer show it.
      this.bumpActSeq(task.id);
      screenshotPath = res.lastScreenshotPath ?? null;
      resultText = `seek ${res.status} after ${res.moves.length} moves (${Math.round(res.ms / 1000)} s): ${res.report}${
        res.moves.length ? `\nMoves:\n${res.moves.map((m) => `- ${m}`).join("\n")}` : ""
      }`;
      resultJson = { status: res.status, report: res.report, moves: res.moves };
      isError = res.status === "error";
    }
    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "seek",
      args,
      resultText,
      resultJson,
      isError,
      screenshotPath,
      durationMs: Date.now() - startMs,
      parentToolCallId: script?.parentToolCallId,
    });
    const scriptStop = script ? gateStops[0] : undefined;
    return { isError, terminated: false, cancelled: false, ...(scriptStop ? { scriptStop } : {}) };
  }

  /**
   * run_script: one script calls the primitives, each through the handler the model's own
   * call would use (same gate, same write-ahead per step), as a child row of this call. A
   * step that would need approval, a block or a hand-off stops the script; the lead runs
   * that step itself next. The script is written ahead in the checkpoint and never re-run.
   */
  private async handleRunScriptTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    settings: AppSettings
  ): Promise<ToolRunResult> {
    const code = typeof args.code === "string" ? args.code : "";
    const purpose = typeof args.purpose === "string" ? args.purpose.trim() : "";
    if (!code.trim()) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "run_script",
        args,
        resultText: "Invalid run_script arguments: code is required.",
        resultJson: { error: "invalid_args" },
        isError: true,
        durationMs: 0,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    await this.store.tasks.updateCheckpoint(task.id, setInflightScript(task.checkpoint, toolCallId, purpose, this.now()));
    const searched =
      this.webTools === null || (await this.store.toolCalls.listByTask(task.id)).some((tc) => tc.toolName === "web_search");
    const script: ScriptCall = { parentToolCallId: toolCallId };
    const host: ScriptHost = {
      call: async (name, primitiveArgs) => {
        if (control.cancelRequested) return { kind: "stop", stop: { status: "cancelled" } };
        const spec = PRIMITIVES[name];
        const childId = randomUUID();
        // Fresh each call: a handler writes the checkpoint it is given, inflightScript included.
        const current = (await this.store.tasks.get(task.id)) ?? task;
        const res = await this.tracedTool(childId, spec.toolName, { turn, primitive: name }, () =>
          this.executeSingleTool(
            current,
            control,
            turn,
            llmCallId,
            childId,
            { id: childId, name: spec.toolName, input: spec.toolInput(primitiveArgs) },
            settings,
            script
          )
        );
        if (res.terminated || res.cancelled) return { kind: "stop", stop: { status: "cancelled" } };
        if (res.scriptStop) return { kind: "stop", stop: res.scriptStop };
        const row = await this.store.toolCalls.get(childId);
        return { kind: "ok", toolCallId: childId, text: row?.resultText ?? "", isError: res.isError, data: row?.resultJson ?? null };
      },
    };

    const result = await this.telemetry.span(
      {
        kind: "script",
        name: purpose || "run_script",
        ref: { table: "tool_calls", id: toolCallId },
        attrs: { purpose, lines: code.split("\n").length, chars: code.length },
      },
      async (span) => {
        const run = await runScript(code, host, { searched });
        span.set({
          outcome: run.outcome.status,
          calls: run.calls.length,
          primitiveCount: run.primitiveCount,
          primitives: run.primitives,
          usedMs: run.ms,
          wallMs: run.limits.wallMs,
          maxCalls: run.limits.maxCalls,
        });
        const status = run.outcome.status;
        if (status === "timeout" || status === "cancelled" || status === "blocked") span.status(status);
        else if (status === "error" || status === "call_cap" || status === "memory") span.status("error", run.outcome.message);
        return run;
      }
    );
    const { outcome } = result;
    const isError = scriptOutcomeIsError(outcome);
    const latest = (await this.store.tasks.get(task.id)) ?? task;
    await this.store.transaction(async (tx) => {
      await tx.tasks.updateCheckpoint(task.id, clearInflightScript(latest.checkpoint));
      await tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "run_script",
        args,
        resultText: formatScriptResult(purpose, result),
        resultJson: {
          ...outcome,
          primitiveCount: result.primitiveCount,
          calls: result.calls.map(({ toolCallId: id, toolName, isError: failed }) => ({ toolCallId: id, toolName, isError: failed })),
        },
        isError,
        durationMs: Date.now() - startMs,
      });
    });

    if (outcome.status === "cancelled") {
      // A primitive that saw the cancel has already closed the task; otherwise close it here.
      if ((await this.store.tasks.get(task.id))?.status !== "cancelled") {
        await this.finalizeCancelledTask(latest, "Task cancelled by owner.");
      }
      return { isError: true, terminated: true, cancelled: true };
    }
    return { isError, terminated: false, cancelled: false };
  }

  /** A script's waitFor: looks at the page until the text shows (or goes), at most 30 s. Changes nothing, so no gate. */
  private async handleWaitForTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number,
    script: ScriptCall | null
  ): Promise<ToolRunResult> {
    const parsed = parseWaitForArgs(args);
    const engine = this.engine;
    let resultText: string;
    let resultJson: Record<string, unknown>;
    let wait: WaitSummary | undefined;
    if (typeof parsed === "string" || !engine.progress) {
      resultText = typeof parsed === "string" ? parsed : "waitFor is not available on this browser: use observe.";
      resultJson = { error: resultText };
    } else {
      const res = await waitForPage(
        { progress: (find) => engine.progress!(find), now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
        parsed
      );
      const endedBy = res.ready ? "done_signal" : res.progressed ? "limit" : "stalled";
      wait = { waitedMs: res.waitedMs, extendedMs: 0, endedBy };
      resultText = formatWaitFor(parsed, res);
      resultJson = { ...res, extendedMs: 0, endedBy };
    }
    const isError = wait === undefined;
    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "wait_for",
      args,
      resultText,
      resultJson,
      isError,
      durationMs: Date.now() - startMs,
      parentToolCallId: script?.parentToolCallId,
    });
    return { isError, terminated: false, cancelled: false, ...(wait ? { wait } : {}) };
  }

  /** send_message: a message to the owner on telegram, panel or phone, through the outbox. */
  private async handleSendMessageTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const channel = args.channel === "telegram" || args.channel === "panel" || args.channel === "phone" ? args.channel : null;
    const text = typeof args.text === "string" ? args.text.trim() : "";
    let resultText: string;
    let isError = false;
    let savedArgs = args;
    if (!channel || !text) {
      resultText = "Invalid send_message arguments: give channel (telegram, panel or phone) and text.";
      isError = true;
    } else if (leaksPrompt(text)) {
      resultText = `Not sent: the message ${PROMPT_LEAK_REASON}.`;
      isError = true;
      savedArgs = { ...args, text: redactPrompt(text) };
      await recordLeakBlock(this.telemetry, "send_message", null, { rule: "prompt-leak", reason: resultText }, { channel });
    } else if (this.auth?.looksLikePasscode(text)) {
      resultText = "Not sent: the message looks like it contains a secret.";
      isError = true;
    } else if (channel === "telegram" && (await this.telegramConfigured?.()) === false) {
      resultText = "Not sent: Telegram does not reach this user (no bot, or no chat linked on their account page).";
      isError = true;
    } else if (this.channels && !this.channels.has(channel)) {
      resultText = `Not sent: ${channel} does not reach this user. Use ${[...this.channels].join(" or ")}.`;
      isError = true;
    } else {
      await this.store.outbox.enqueue({
        taskId: task.id,
        conversationId: task.conversationId,
        channel,
        kind: "text",
        payload: { text },
        nextAttemptAt: this.now(),
      });
      resultText = `Queued for the owner on ${channel}.`;
    }
    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "send_message",
      args: savedArgs,
      resultText,
      resultJson: isError ? { error: resultText } : { channel, queued: true },
      isError,
      durationMs: Date.now() - startMs,
    });
    return { isError, terminated: false, cancelled: false };
  }

  /**
   * compose: text the owner wants posted in their name, from their exact words, with names
   * checked against the page and the web. The text is kept on the checkpoint: act only
   * types long text that matches it, and approvals show it to the owner.
   */
  private async handleComposeTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const field = (key: string) => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
    const request = {
      ownerWords: field("ownerWords"),
      purpose: field("purpose"),
      subject: field("subject"),
      language: field("language") || undefined,
    };
    let resultText: string;
    let resultJson: Record<string, unknown>;
    let isError = true;
    let checkpoint = task.checkpoint;
    if (!request.ownerWords || !request.purpose || !request.subject) {
      resultText = "Invalid compose arguments: give ownerWords (the owner's exact words), purpose and subject.";
      resultJson = { error: "invalid_args" };
    } else {
      try {
        const webTools = this.webTools;
        const { facts, result, firstProblems } = await composeOwnerText(request, {
          llm: this.llm,
          checkModel: process.env.HELPER_MODEL?.trim() || "claude-haiku-5-5",
          readPage: async () => {
            try {
              const snap = await this.engine.snapshot({ screenshot: "never" });
              return `${snap.title}\n${snap.pageText ?? ""}`;
            } catch {
              return null;
            }
          },
          search: webTools ? (input) => webTools.search(input) : null,
        });
        resultJson = { facts, result, firstProblems };
        const corrections = result.corrections.map((c) => `- ${c.said} -> ${c.used}`);
        if (result.problems.length > 0) {
          resultText = [
            "compose could not write text that says only what the owner said:",
            ...result.problems.map((p) => `- ${p}`),
            "",
            "Last draft (do not type it):",
            result.text,
            "",
            "Ask the owner with ask_user how to word it, then call compose again with their words.",
          ].join("\n");
        } else {
          isError = false;
          checkpoint = { ...task.checkpoint, composed: { text: result.text, corrections: result.corrections } };
          resultText = [
            "Type this text exactly, character for character, with one act fill step:",
            result.text,
            "",
            ...(corrections.length > 0
              ? [
                  "Name corrections (the owner said -> used):",
                  ...corrections,
                  "List every correction in your finish summary to the owner.",
                ]
              : ["Name corrections: none."]),
          ].join("\n");
        }
      } catch (err) {
        resultText = `compose failed: ${errorText(err)}`;
        resultJson = { error: "compose_failed" };
      }
    }
    await this.store.transaction(async (tx) => {
      if (checkpoint !== task.checkpoint) await tx.tasks.updateCheckpoint(task.id, checkpoint);
      await tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "compose",
        args,
        resultText,
        resultJson,
        isError,
        durationMs: Date.now() - startMs,
      });
    });
    return { isError, terminated: false, cancelled: false };
  }

  /** Helper rounds this task has already run (refused calls do not count). */
  private async helperRoundsSoFar(taskId: string): Promise<number> {
    const calls = await this.store.toolCalls.listByTask(taskId);
    return calls.filter(
      (c) => c.toolName === "run_helpers" && !(c.resultJson as { error?: string } | null)?.error
    ).length;
  }

  /** The previous ended request of this task's conversation, for a follow-up's first message. */
  private async loadPreviousTaskContext(task: TaskRecord): Promise<string | null> {
    try {
      const tasks = await this.store.tasks.listByConversation(task.conversationId);
      return previousTaskContext(task, tasks, this.now());
    } catch (err) {
      this.log(`[conversation] previous task context unavailable: ${errorText(err)}`);
      return null;
    }
  }

  /** run_helpers: parallel look-up helpers, each in its own browser; their reports are the result. */
  private async handleRunHelpersTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const briefs = Array.isArray(args.helpers)
      ? (args.helpers as Array<Record<string, unknown>>)
          .filter((h) => h && typeof h.brief === "string" && h.brief.trim().length > 0)
          .slice(0, 4)
          .map((h) => ({ brief: String(h.brief).trim(), startUrl: typeof h.startUrl === "string" ? h.startUrl : undefined }))
      : [];
    const maxRounds = this.limits().helperMaxRounds;
    let resultText: string;
    let resultJson: Record<string, unknown>;
    let isError = false;
    if (!this.helpers) {
      resultText = "Helpers are not configured in this app; do the work yourself.";
      resultJson = { error: "not_configured" };
      isError = true;
    } else if (briefs.length === 0) {
      resultText = "Invalid run_helpers arguments: give 1-4 helpers with a brief each.";
      resultJson = { error: "invalid_args" };
      isError = true;
    } else if ((await this.helperRoundsSoFar(task.id)) >= maxRounds) {
      resultText = `All ${maxRounds} helper rounds are used. Finish now with what you have: done if every criterion is proven, otherwise could_not saying what is still unknown.`;
      resultJson = { error: "helper_rounds_exhausted" };
      isError = true;
    } else {
      const round = (await this.helperRoundsSoFar(task.id)) + 1;
      const latest = (await this.store.tasks.get(task.id)) ?? task;
      const criteria = latest.checkpoint.criteria;
      const reports = await this.helpers.run({
        taskId: task.id,
        goal: task.goal,
        criteria,
        briefs,
        facts: await this.ownerFacts(),
        isCancelled: () => control.cancelRequested,
        onProgress: (line) => this.log(`[helpers] ${line}`),
      });
      resultText = reports
        .map((r, i) => `Helper ${i + 1} (${r.status}, ${Math.round(r.ms / 1000)} s): ${briefs[i].brief}\n${r.report}`)
        .join("\n\n");
      resultText += `\n\n${orchestratorRoundNote(
        round,
        criteria,
        reports.map((r, i) => ({ status: r.status, brief: briefs[i].brief, report: r.report })),
        maxRounds,
      )}`;
      resultJson = { reports, round };
      isError = reports.every((r) => r.status !== "done");
    }
    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "run_helpers",
      args,
      resultText,
      resultJson,
      isError,
      durationMs: Date.now() - startMs,
    });
    return { isError, terminated: control.cancelRequested, cancelled: control.cancelRequested };
  }

  private async handleRecallTool(
    task: TaskRecord,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "recall",
        args,
        resultText: "Invalid recall arguments: query is required.",
        resultJson: { error: "invalid_args" },
        isError: true,
        durationMs: Date.now() - startMs,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    let resultText: string;
    let resultJson: Record<string, unknown>;

    if (this.retriever) {
      const retrieved = await this.retriever.recall({
        taskId: task.id,
        turn,
        query,
      });
      resultText =
        retrieved.items.length > 0
          ? retrieved.items.map((it) => `[${it.kind}] ${it.text}`).join("\n")
          : "No matching memory entries found.";
      resultJson = {
        items: retrieved.items,
        totalTokens: retrieved.totalTokens,
      };
    } else {
      const episodes = await this.store.episodes.search(query, undefined, 5);
      resultText =
        episodes.length > 0
          ? episodes
              .map(
                (ep) =>
                  `[episode:${ep.kind}] ${ep.goal ?? ep.channel}: ${ep.summary}`
              )
              .join("\n")
          : "No matching episodes found.";
      resultJson = { episodeIds: episodes.map((e) => e.id) };
    }

    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "recall",
      args,
      resultText,
      resultJson,
      isError: false,
      durationMs: Date.now() - startMs,
    });

    return { isError: false, terminated: false, cancelled: false };
  }

  private async handleAskUserTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const question =
      typeof args.question === "string" ? args.question.trim() : "";
    if (!question) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "ask_user",
        args,
        resultText: "Invalid ask_user arguments: question is required.",
        resultJson: { error: "invalid_args" },
        isError: true,
        durationMs: Date.now() - startMs,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    await this.store.transaction(async (tx) => {
      await tx.tasks.updateStatus(task.id, "waiting_user", {
        pendingQuestion: question,
      });
      await tx.outbox.enqueue({
        taskId: task.id,
        conversationId: task.conversationId,
        channel: task.channel,
        kind: "question",
        payload: { text: question, question },
        nextAttemptAt: this.now(),
      });
    });

    this.emit({
      type: "question-asked",
      taskId: task.id,
      question,
      channel: task.channel,
      at: this.now().getTime(),
    });

    const waitRes = await this.waitForUserAnswer(control);
    if (waitRes.cancelled || control.cancelRequested) {
      await this.finalizeCancelledTask(
        task,
        "Task cancelled while waiting for answer."
      );
      return { isError: true, terminated: true, cancelled: true };
    }

    const answer = waitRes.answer ?? "";
    this.emit({
      type: "question-answered",
      taskId: task.id,
      answer,
      channel: task.channel,
      at: this.now().getTime(),
    });

    await this.store.transaction(async (tx) => {
      await tx.tasks.updateStatus(task.id, "running", { pendingQuestion: null });
      await tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "ask_user",
        args,
        resultText: `Owner answered: ${answer}`,
        resultJson: { question, answer },
        isError: false,
        durationMs: Date.now() - startMs,
      });
    });

    return { isError: false, terminated: false, cancelled: false };
  }

  private async handleHandOffTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const reason =
      typeof args.reason === "string" && args.reason.trim().length > 0
        ? args.reason.trim()
        : "Human verification required";

    const res = await this.performHandoffPause(
      task,
      control,
      turn,
      llmCallId,
      toolCallId,
      reason
    );
    return {
      isError: res.isError,
      terminated: res.cancelled,
      cancelled: res.cancelled,
    };
  }

  private async performHandoffPause(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string | null,
    toolCallId: string,
    reason: string,
    takeLookAndRecordToolCall = true
  ): Promise<{ isError: boolean; cancelled: boolean; resultText: string }> {
    const startMs = Date.now();
    const linksTo = await this.phoneLinksGoTo(task);
    if (linksTo === null) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "hand_off",
        args: { reason },
        resultText: TELEGRAM_MISSING_REASON,
        resultJson: { error: "telegram_not_configured" },
        isError: true,
        durationMs: 0,
      });
      await this.finalizeCancelledTask(task, TELEGRAM_MISSING_REASON);
      return { isError: true, cancelled: true, resultText: TELEGRAM_MISSING_REASON };
    }

    const settings = await this.store.settings.get();
    const rawToken = randomUUID();
    const tokenHash = sha256Hex(rawToken);
    const currentUrl = await this.safeEngineUrl();
    const portalBase = (
      this.getPortalBaseUrl?.() ?? "http://127.0.0.1:4300"
    ).replace(/\/+$/, "");
    const portalUrl = `${portalBase}/portal/${encodeURIComponent(rawToken)}`;
    // On the phone the owner may first have to finish a call, find Telegram and solve the check.
    const handoffSeconds =
      task.channel === "phone"
        ? Math.max(settings.handoffTimeoutSeconds, PHONE_HANDOFF_MIN_SECONDS)
        : settings.handoffTimeoutSeconds;
    const expiresAt = new Date(this.now().getTime() + handoffSeconds * 1000);

    const handoff = await this.store.transaction(async (tx) => {
      const created = await tx.handoffs.create({
        taskId: task.id,
        toolCallId,
        reason,
        url: currentUrl || this.shopUrl,
        tokenHash,
        expiresAt,
      });
      await tx.tasks.updateStatus(task.id, "waiting_handoff");

      const payload = {
        handoffId: created.id,
        taskId: task.id,
        reason,
        url: currentUrl || this.shopUrl,
        portalUrl,
        ...(linksTo ? { linksSentTo: linksTo } : {}),
      };
      await tx.outbox.enqueue({
        taskId: task.id,
        conversationId: task.conversationId,
        channel: task.channel,
        kind: "handoff_request",
        payload,
        nextAttemptAt: this.now(),
      });
      if (linksTo) {
        await tx.outbox.enqueue({
          taskId: task.id,
          conversationId: task.conversationId,
          channel: linksTo,
          kind: "handoff_request",
          payload,
          nextAttemptAt: this.now(),
        });
      }
      return created;
    });

    this.emit({
      type: "handoff-requested",
      taskId: task.id,
      handoffId: handoff.id,
      reason,
      url: currentUrl || this.shopUrl,
      portalUrl,
      ...(linksTo ? { linksSentTo: linksTo } : {}),
      channel: task.channel,
      at: this.now().getTime(),
    });

    const outcome = await this.waitForHandoff(
      control,
      handoff.id,
      handoff.expiresAt
    );

    this.emit({
      type: "handoff-resolved",
      taskId: task.id,
      handoffId: handoff.id,
      status: outcome,
      at: this.now().getTime(),
    });

    if (outcome === "cancelled" || control.cancelRequested) {
      const msg = "Verification handoff was cancelled by the owner.";
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "hand_off",
        args: { reason },
        resultText: msg,
        resultJson: { handoffId: handoff.id, outcome: "cancelled" },
        isError: true,
        durationMs: Date.now() - startMs,
      });
      await this.finalizeCancelledTask(
        task,
        "Cancelled during verification handoff."
      );
      return { isError: true, cancelled: true, resultText: msg };
    }

    if (outcome === "expired") {
      const msg = "Verification handoff expired before completion.";
      await this.store.transaction(async (tx) => {
        await tx.tasks.updateStatus(task.id, "running");
        await tx.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: "hand_off",
          args: { reason },
          resultText: msg,
          resultJson: { handoffId: handoff.id, outcome: "expired" },
          isError: true,
          durationMs: Date.now() - startMs,
        });
      });
      return { isError: true, cancelled: false, resultText: msg };
    }

    if (!takeLookAndRecordToolCall) {
      const resumedUrl = await this.safeEngineUrl();
      const originCheck = this.gate.checkOrigin(resumedUrl, this.allowRealWeb);
      await this.store.tasks.updateStatus(task.id, "running");
      if (!originCheck.allowed) {
        const msg =
          originCheck.reason ??
          `Handoff resumed on disallowed origin "${resumedUrl}".`;
        return { isError: true, cancelled: false, resultText: msg };
      }
      return { isError: false, cancelled: false, resultText: "Resumed" };
    }

    const resumed = await this.completeHandoffResume(
      task,
      handoff.id,
      reason,
      turn,
      llmCallId,
      toolCallId,
      Date.now() - startMs
    );
    return {
      isError: resumed.isError,
      cancelled: false,
      resultText: resumed.resultText,
    };
  }

  private async completeHandoffResume(
    task: TaskRecord,
    handoffId: string,
    reason: string,
    turn: number,
    llmCallId: string | null,
    toolCallId: string,
    durationMs = 0
  ): Promise<{ task: TaskRecord; isError: boolean; resultText: string }> {
    const resumedUrl = await this.safeEngineUrl();
    const originCheck = this.gate.checkOrigin(resumedUrl, this.allowRealWeb);
    if (!originCheck.allowed) {
      const msg =
        originCheck.reason ??
        `Handoff resumed on disallowed origin "${resumedUrl}".`;
      const updated = await this.store.transaction(async (tx) => {
        await tx.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: "hand_off",
          args: { reason },
          resultText: msg,
          resultJson: { handoffId, outcome: "resumed", blockedOrigin: true },
          isError: true,
          durationMs,
        });
        return (await tx.tasks.updateStatus(task.id, "running")) ?? task;
      });
      return { task: updated, isError: true, resultText: msg };
    }

    const freshSnap = await this.takeLookSnapshot(task.id, turn, { screenshot: "never" });
    // The owner worked the page during the hand-off: no older screenshot is valid now.
    this.screenshotStamps.delete(task.id);
    const resultText = `Owner completed handoff and resumed.\n${formatSnapshotResultText(freshSnap)}`;

    const updated = await this.store.transaction(async (tx) => {
      const tc = await tx.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "hand_off",
        args: { reason },
        resultText,
        resultJson: {
          handoffId,
          outcome: "resumed",
          url: resumedUrl,
          snapshot: stripSnapshotBase64(freshSnap),
        },
        isError: false,
        durationMs,
      });
      this.snapshotCache.set(tc.id, freshSnap);
      return (await tx.tasks.updateStatus(task.id, "running")) ?? task;
    });

    return { task: updated, isError: false, resultText };
  }

  private async handleRunSkillTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const skillId = typeof args.skillId === "string" ? args.skillId.trim() : "";
    const params =
      args.params && typeof args.params === "object" && !Array.isArray(args.params)
        ? (args.params as Record<string, string>)
        : {};

    const skill = skillId
      ? this.skills
        ? await this.skills.get(skillId)
        : await this.store.skills.get(skillId)
      : null;

    if (!skill || !skill.active) {
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "run_skill",
        args,
        resultText: `Skill "${skillId}" not found or inactive.`,
        resultJson: { skillId, error: "skill_not_found" },
        isError: true,
        durationMs: 0,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    return this.executeSkillSteps(
      task,
      control,
      turn,
      llmCallId,
      toolCallId,
      skill,
      params
    );
  }

  private async executeSkillSteps(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string | null,
    toolCallId: string,
    skill: SkillRecord,
    params: Record<string, string>
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    let steps: Step[];
    try {
      steps = this.skills
        ? this.skills.instantiateSteps(skill, params)
        : instantiateSkillStepsFallback(skill, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "run_skill",
        args: { skillId: skill.id, params },
        resultText: `Failed to instantiate skill "${skill.name}": ${msg}`,
        resultJson: { skillId: skill.id, error: msg },
        isError: true,
        durationMs: 0,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    const settings = await this.store.settings.get();
    const res = await this.runActSteps(
      task,
      control,
      turn,
      llmCallId,
      toolCallId,
      "run_skill",
      { skillId: skill.id, params },
      steps,
      settings
    );

    if (!res.isError && !res.cancelled) {
      this.lastCompletedSkill = { skillId: skill.id, params };
    }

    return res;
  }

  private async handleFinishTool(
    task: TaskRecord,
    control: ActiveRunControl,
    turn: number,
    llmCallId: string,
    toolCallId: string,
    args: Record<string, unknown>,
    startMs: number
  ): Promise<{ isError: boolean; terminated: boolean; cancelled: boolean }> {
    const claim: FinishClaim = {
      status: args.status === "could_not" ? "could_not" : "done",
      summary: typeof args.summary === "string" ? args.summary : "",
      evidence: Array.isArray(args.evidence)
        ? (args.evidence as FinishClaim["evidence"])
        : [],
      ...(Array.isArray(args.checkedRefs)
        ? { checkedRefs: args.checkedRefs as string[] }
        : {}),
    };

    if (leaksPrompt(claim.summary)) {
      const reason = `Finish refused: the summary ${PROMPT_LEAK_REASON}.`;
      await recordLeakBlock(this.telemetry, "finish", null, { rule: "prompt-leak", reason });
      await this.store.toolCalls.append({
        id: toolCallId,
        taskId: task.id,
        llmCallId,
        turn,
        toolName: "finish",
        // The refused text is not kept: the panel shows tool calls.
        args: { ...args, summary: redactPrompt(claim.summary) },
        resultText: reason,
        resultJson: { accepted: false, rejectionReason: reason },
        isError: true,
        durationMs: Date.now() - startMs,
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    const rawToolCalls = await this.store.toolCalls.listByTask(task.id);
    const toolCallsForVerification = this.normalizeResolvedUnknowns(rawToolCalls);
    const approvals = await this.collectTaskApprovals(task.id, rawToolCalls);

    const verification = await verifyTaskCompletion({
      task,
      claim,
      toolCalls: toolCallsForVerification,
      approvals,
      llm: this.llm,
      now: this.now(),
      timeZone: this.timeZone(),
    });

    if (verification.llmResponse) {
      await this.store.llmCalls.append({
        taskId: task.id,
        turn,
        purpose: "completion_check",
        model: verification.llmResponse.model,
        inputTokens: verification.llmResponse.usage.inputTokens,
        outputTokens: verification.llmResponse.usage.outputTokens,
        cacheReadTokens: verification.llmResponse.usage.cacheReadTokens,
        cacheWriteTokens: verification.llmResponse.usage.cacheWriteTokens,
        durationMs: verification.llmResponse.durationMs,
        stopReason: "end_turn",
        responseText: JSON.stringify(verification.llmResponse.data),
      });
    }

    if (!verification.accepted) {
      const nextCp = incrementFinishRejections(task.checkpoint);
      await this.store.transaction(async (tx) => {
        await tx.tasks.updateCheckpoint(task.id, nextCp);
        await tx.toolCalls.append({
          id: toolCallId,
          taskId: task.id,
          llmCallId,
          turn,
          toolName: "finish",
          args,
          resultText: `Finish rejected: ${verification.rejectionReason}`,
          resultJson: {
            accepted: false,
            rejectionReason: verification.rejectionReason,
          },
          isError: true,
          durationMs: Date.now() - startMs,
        });
      });
      return { isError: true, terminated: false, cancelled: false };
    }

    await this.store.toolCalls.append({
      id: toolCallId,
      taskId: task.id,
      llmCallId,
      turn,
      toolName: "finish",
      args,
      resultText: verification.summary,
      resultJson: {
        accepted: true,
        terminalStatus: verification.terminalStatus,
        reason: verification.reason,
      },
      isError: false,
      durationMs: Date.now() - startMs,
    });

    const incremented =
      (await this.store.tasks.incrementTurns(
        task.id,
        -task.consecutiveFailedTurns
      )) ?? task;

    await this.finishTask(
      incremented,
      control,
      verification.terminalStatus,
      verification.summary,
      Boolean(incremented.skillId)
    );
    return { isError: false, terminated: true, cancelled: false };
  }

  /**
   * Keeps historical `outcome_unknown` records intact in Postgres while allowing
   * `verifyTaskCompletion` to accept completion once a subsequent successful `look`
   * has inspected the page after the crash.
   */
  private normalizeResolvedUnknowns(
    toolCalls: ToolCallRecord[]
  ): ToolCallRecord[] {
    let lastValidLookIdx = -1;
    for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
      if (isObserveTool(toolCalls[i].toolName) && !toolCalls[i].isError) {
        lastValidLookIdx = i;
        break;
      }
    }

    return toolCalls.map((tc, idx) => {
      if (
        tc.resultJson?.status === "outcome_unknown" &&
        lastValidLookIdx > idx
      ) {
        return {
          ...tc,
          resultJson: {
            ...tc.resultJson,
            status: "resolved_by_look",
          },
        };
      }
      return tc;
    });
  }

  private async collectTaskApprovals(
    taskId: string,
    toolCalls: ToolCallRecord[]
  ): Promise<ApprovalRecord[]> {
    const ids = new Set(this.taskApprovalIds.get(taskId) ?? []);
    for (const tc of toolCalls) {
      const single = tc.resultJson?.approvalId;
      if (typeof single === "string") ids.add(single);
      const list = tc.resultJson?.approvalIds;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string") ids.add(item);
        }
      }
    }
    const pending = await this.store.approvals.getPendingForTask(taskId);
    if (pending) ids.add(pending.id);

    const records: ApprovalRecord[] = [];
    for (const id of ids) {
      const rec = await this.store.approvals.get(id);
      if (rec && rec.taskId === taskId) {
        records.push(rec);
      }
    }
    return records;
  }

  private recordTaskApprovalId(taskId: string, approvalId: string): void {
    const set = this.taskApprovalIds.get(taskId) ?? new Set<string>();
    set.add(approvalId);
    this.taskApprovalIds.set(taskId, set);
  }

  private async finishTask(
    task: TaskRecord,
    control: ActiveRunControl,
    terminalStatus: TerminalTaskStatus,
    summary: string,
    showRunAgain: boolean
  ): Promise<void> {
    const finishedAt = this.now();
    await this.store.transaction(async (tx) => {
      await tx.tasks.finish(task.id, terminalStatus, summary, finishedAt);
      await tx.outbox.enqueue({
        taskId: task.id,
        conversationId: task.conversationId,
        channel: task.channel,
        kind: "text",
        payload: {
          text: summary,
          status: terminalStatus,
          ...(showRunAgain ? { showRunAgain: true } : {}),
        },
        nextAttemptAt: finishedAt,
      });
    });

    const elapsedMs = Math.max(0, finishedAt.getTime() - control.startedAtMs);
    this.emit({
      type: "task-finished",
      taskId: task.id,
      status: terminalStatus,
      summary,
      turns: task.turnCount,
      ms: elapsedMs,
      mode: task.mode,
      channel: task.channel,
      at: finishedAt.getTime(),
    });

    await this.telemetry.phase("after_answer", () => this.runPostTaskHooks(task, terminalStatus));
    this.cleanupControl(control);
    await this.startNextQueuedIfAny();
  }

  private async finalizeCancelledTask(
    task: TaskRecord,
    summary: string
  ): Promise<void> {
    const finishedAt = this.now();
    await this.store.transaction(async (tx) => {
      await tx.tasks.setPendingQuestion(task.id, null);
      await tx.tasks.finish(task.id, "cancelled", summary, finishedAt);
      await tx.outbox.enqueue({
        taskId: task.id,
        conversationId: task.conversationId,
        channel: task.channel,
        kind: "text",
        payload: { text: summary, status: "cancelled" },
        nextAttemptAt: finishedAt,
      });
    });

    const control = this.activeControl;
    const elapsedMs = control
      ? Math.max(0, finishedAt.getTime() - control.startedAtMs)
      : 0;
    this.emit({
      type: "task-finished",
      taskId: task.id,
      status: "cancelled",
      summary,
      turns: task.turnCount,
      ms: elapsedMs,
      mode: task.mode,
      channel: task.channel,
      at: finishedAt.getTime(),
    });

    await this.telemetry.phase("after_answer", () => this.runPostTaskHooks(task, "cancelled"));
    if (control && control.taskId === task.id) {
      this.cleanupControl(control);
    }
    await this.startNextQueuedIfAny();
  }

  private async handleUnexpectedRunError(
    task: TaskRecord,
    err: unknown
  ): Promise<void> {
    const latest = await this.store.tasks.get(task.id);
    if (
      !latest ||
      latest.status === "done" ||
      latest.status === "unconfirmed" ||
      latest.status === "could_not" ||
      latest.status === "failed" ||
      latest.status === "cancelled"
    ) {
      return;
    }

    const msg = err instanceof Error ? err.message : String(err);
    const control = this.activeControl ?? this.createRunControl(latest);
    await this.finishTask(
      latest,
      control,
      "failed",
      `Task failed: ${msg}`,
      false
    );
  }

  private async runPostTaskHooks(
    task: TaskRecord,
    terminalStatus: TerminalTaskStatus
  ): Promise<void> {
    // The tabs the task's clicks opened close with it (only those).
    await this.engine.releaseTabs?.().catch(() => undefined);
    // Per-task visual state ends with the task.
    this.screenshotStamps.delete(task.id);
    this.actSeq.delete(task.id);
    this.lastClickCovered.delete(task.id);
    if (this.skills && task.mode === "replay" && task.skillId) {
      try {
        await this.skills.recordOutcome(
          task.skillId,
          terminalStatus === "done"
        );
      } catch (err) {
        this.log(`[skills] task ${task.id}: replay outcome not recorded: ${errorText(err)}`);
      }
    }
    if (this.episodes) {
      try {
        await this.episodes.writeTaskEpisode(task.id);
      } catch (err) {
        this.log(`[episode] task ${task.id}: episode not written: ${errorText(err)}`);
      }
    }
    if (this.learner) {
      try {
        await this.learner.learnFromTask(task.id);
      } catch (err) {
        this.log(`[learning] task ${task.id}: nothing learned: ${errorText(err)}`);
      }
    }
    if (this.onAfterTaskFinished) {
      try {
        await this.onAfterTaskFinished(task.id);
      } catch {
        // Ignore hook errors.
      }
    }
  }

  private startNextQueuedIfAny(): Promise<void> {
    return this.queue.startNext();
  }

  /** The queue picked this user's queued task to run next. */
  async startQueued(next: TaskRecord): Promise<void> {
    const started = await this.store.tasks.updateStatus(next.id, "running", {
      startedAt: this.now(),
    });
    if (started) this.launchAiTask(started);
  }

  /**
   * Where a phone task's approval or verification link goes besides the call: Telegram, else a
   * confirmed email; null when neither reaches the user; undefined for a task off the phone, or
   * when the runner cannot tell (no copy is sent then).
   */
  private async phoneLinksGoTo(task: TaskRecord): Promise<LinkChannel | null | undefined> {
    if (task.channel !== "phone") return undefined;
    if (this.linksGoTo) return this.linksGoTo();
    const telegram = await this.telegramConfigured?.();
    return telegram === undefined ? undefined : telegram ? "telegram" : null;
  }

  private async createPendingApproval(
    task: TaskRecord,
    toolCallId: string,
    level: ApprovalLevel,
    step: Step,
    site: string,
    summary: string,
    ttlSeconds: number,
    facts: GateDecisionRecord | null = null,
    linksTo: LinkChannel | undefined = undefined
  ): Promise<{ approval: ApprovalRecord; rawToken: string; approvalUrl?: string }> {
    let approval: ApprovalRecord;
    let rawToken: string;
    // The owner sees the exact text going out under their name before approving.
    const composed = task.checkpoint.composed;
    if (composed) summary = `${summary}\n\n${composedApprovalNote(composed)}`;

    if (this.auth) {
      const created = await this.auth.createApprovalRequest({
        taskId: task.id,
        toolCallId,
        level,
        step,
        site,
        summary,
        ttlSeconds,
        facts,
      });
      approval = created.approval;
      rawToken = created.rawToken;
    } else {
      rawToken = randomUUID();
      approval = await this.store.approvals.create({
        taskId: task.id,
        toolCallId,
        level,
        step,
        site,
        summary,
        tokenHash: sha256Hex(rawToken),
        expiresAt: new Date(this.now().getTime() + ttlSeconds * 1000),
        facts,
      });
    }

    const baseUrl = (
      this.getApprovalBaseUrl?.() ??
      this.getPortalBaseUrl?.() ??
      "http://127.0.0.1:4200"
    ).replace(/\/+$/, "");
    const approvalUrl =
      level === "full" || this.getApprovalBaseUrl || this.getPortalBaseUrl
        ? `${baseUrl}/approve/${encodeURIComponent(approval.id)}?token=${encodeURIComponent(rawToken)}`
        : undefined;

    await this.store.transaction(async (tx) => {
      await tx.tasks.updateStatus(task.id, "waiting_approval");
      const payload = {
        approvalId: approval.id,
        taskId: task.id,
        level,
        summary,
        ...(approvalUrl ? { approvalUrl } : {}),
        ...(linksTo ? { linksSentTo: linksTo } : {}),
      };
      await tx.outbox.enqueue({
        taskId: task.id,
        conversationId: task.conversationId,
        channel: task.channel,
        kind: "approval_request",
        payload,
        nextAttemptAt: this.now(),
      });
      if (linksTo) {
        await tx.outbox.enqueue({
          taskId: task.id,
          conversationId: task.conversationId,
          channel: linksTo,
          kind: "approval_request",
          payload,
          nextAttemptAt: this.now(),
        });
      }
    });

    return { approval, rawToken, approvalUrl };
  }

  private waitForApproval(
    control: ActiveRunControl,
    approvalId: string,
    expiresAtIso: string
  ): Promise<ApprovalStatus | "cancelled"> {
    return this.ownerWait<ApprovalStatus | "cancelled">("approval", { table: "approvals", id: approvalId }, (s) => s, () => new Promise((resolve) => {
      const entry: WaiterEntry<ApprovalStatus | "cancelled"> = {
        settled: false,
        resolve: () => undefined,
      };
      let timer: ReturnType<typeof setInterval> | null = null;

      const finish = (status: ApprovalStatus | "cancelled") => {
        if (entry.settled) return;
        entry.settled = true;
        if (timer !== null) clearInterval(timer);
        control.approvalWaiters.delete(approvalId);
        resolve(status);
      };

      entry.resolve = finish;
      control.approvalWaiters.set(approvalId, entry);

      timer = setInterval(() => {
        void (async () => {
          if (entry.settled) return;
          if (control.cancelRequested) {
            finish("cancelled");
            return;
          }
          const rec = await this.store.approvals.get(approvalId);
          if (!rec) {
            finish("denied");
            return;
          }
          if (rec.status !== "pending") {
            finish(rec.status);
            return;
          }
          if (Date.parse(expiresAtIso) <= this.now().getTime()) {
            await this.store.approvals.deny(approvalId, "expired");
            finish("expired");
          }
        })();
      }, WAITER_POLL_MS);
      timer.unref?.();
    }));
  }

  private waitForHandoff(
    control: ActiveRunControl,
    handoffId: string,
    expiresAtIso: string
  ): Promise<HandoffOutcome> {
    return this.ownerWait<HandoffOutcome>("handoff", { table: "handoffs", id: handoffId }, (o) => o, () => new Promise((resolve) => {
      const entry: WaiterEntry<HandoffOutcome> = {
        settled: false,
        resolve: () => undefined,
      };
      let timer: ReturnType<typeof setInterval> | null = null;

      const finish = (outcome: HandoffOutcome) => {
        if (entry.settled) return;
        entry.settled = true;
        if (timer !== null) clearInterval(timer);
        control.handoffWaiters.delete(handoffId);
        resolve(outcome);
      };

      entry.resolve = finish;
      control.handoffWaiters.set(handoffId, entry);

      timer = setInterval(() => {
        void (async () => {
          if (entry.settled) return;
          if (control.cancelRequested) {
            finish("cancelled");
            return;
          }
          const rec = await this.store.handoffs.get(handoffId);
          if (!rec) {
            finish("cancelled");
            return;
          }
          if (rec.status !== "pending") {
            finish(rec.status);
            return;
          }
          if (Date.parse(expiresAtIso) <= this.now().getTime()) {
            await this.store.handoffs.resolve(handoffId, "expired");
            finish("expired");
          }
        })();
      }, WAITER_POLL_MS);
      timer.unref?.();
    }));
  }

  private waitForUserAnswer(
    control: ActiveRunControl
  ): Promise<{ cancelled: boolean; answer?: string }> {
    return this.ownerWait<{ cancelled: boolean; answer?: string }>("question", null, (a) => (a.cancelled ? "cancelled" : "answered"), () => new Promise((resolve) => {
      const entry: WaiterEntry<{ cancelled: boolean; answer?: string }> = {
        settled: false,
        resolve: () => undefined,
      };
      let timer: ReturnType<typeof setInterval> | null = null;

      const finish = (val: { cancelled: boolean; answer?: string }) => {
        if (entry.settled) return;
        entry.settled = true;
        if (timer !== null) clearInterval(timer);
        if (control.userWaiter === entry) {
          control.userWaiter = null;
        }
        resolve(val);
      };

      entry.resolve = finish;
      control.userWaiter = entry;

      timer = setInterval(() => {
        if (entry.settled) return;
        if (control.cancelRequested) {
          finish({ cancelled: true });
        }
      }, WAITER_POLL_MS);
      timer.unref?.();
    }));
  }

  /** The owner's turn as a `wait` span: its time is waiting for the owner, not the agent's work. */
  private ownerWait<T>(
    name: "approval" | "handoff" | "question",
    ref: SpanRef,
    outcomeOf: (value: T) => string,
    wait: () => Promise<T>
  ): Promise<T> {
    return this.telemetry.span({ kind: "wait", name, ref }, async (span) => {
      const value = await wait();
      const outcome = outcomeOf(value);
      span.set({ outcome });
      if (outcome === "cancelled") span.status("cancelled");
      else if (outcome === "expired") span.status("timeout");
      else if (outcome !== "approved" && outcome !== "answered" && outcome !== "resumed") span.status("blocked");
      return value;
    });
  }

  private async buildContextTurnsFromStore(taskId: string): Promise<{
    turns: ContextTurn[];
    pendingOwnerMessages: string[];
    latestSnapshot?: Snapshot;
  }> {
    const [llmCalls, toolCalls, taskMessages] = await Promise.all([
      this.store.llmCalls.listByTask(taskId),
      this.store.toolCalls.listByTask(taskId),
      this.store.messages.listByTask(taskId),
    ]);

    const loopCalls = llmCalls.filter((c) => c.purpose === "loop");
    const toolsByLlmId = new Map<string, ToolCallRecord[]>();
    const orphanTools: ToolCallRecord[] = [];
    // A run_script's primitives are not tool calls of their own: they go under its result.
    const childrenByParent = new Map<string, ToolCallRecord[]>();

    for (const tc of toolCalls) {
      if (tc.parentToolCallId) {
        const arr = childrenByParent.get(tc.parentToolCallId) ?? [];
        arr.push(tc);
        childrenByParent.set(tc.parentToolCallId, arr);
      } else if (tc.llmCallId) {
        const arr = toolsByLlmId.get(tc.llmCallId) ?? [];
        arr.push(tc);
        toolsByLlmId.set(tc.llmCallId, arr);
      } else {
        orphanTools.push(tc);
      }
    }

    let latestSnapshot: Snapshot | undefined;
    const toContextTool = (
      tc: ToolCallRecord
    ): { call: ContextToolCall; result: ContextToolResult } => {
      const cachedSnap = this.snapshotCache.get(tc.id);
      const storedSnap = tc.resultJson?.snapshot as Snapshot | undefined;
      const snap = cachedSnap ?? storedSnap;
      // An act that ends with a page view is as new a look at the page as an observe.
      if ((isObserveTool(tc.toolName) || tc.resultJson?.pageView !== undefined) && snap) {
        latestSnapshot = snap;
      }
      const children = (childrenByParent.get(tc.id) ?? []).map((child) => toContextTool(child).result);
      return {
        call: { id: tc.id, name: tc.toolName, input: tc.args, ...(children.length > 0 ? { children } : {}) },
        result: {
          toolCallId: tc.id,
          toolName: tc.toolName,
          resultText: tc.resultText,
          isError: tc.isError,
          ...(snap ? { snapshot: snap } : {}),
          ...(cachedSnap?.screenshotBase64
            ? { screenshotBase64: cachedSnap.screenshotBase64 }
            : {}),
        },
      };
    };

    const turns: ContextTurn[] = [];
    for (const llmCall of loopCalls) {
      const matching = toolsByLlmId.get(llmCall.id) ?? [];
      const calls: ContextToolCall[] = [];
      const results: ContextToolResult[] = [];
      for (const tc of matching) {
        const mapped = toContextTool(tc);
        calls.push(mapped.call);
        results.push(mapped.result);
      }
      turns.push({
        turn: llmCall.turn,
        assistantText: llmCall.responseText ?? "",
        toolCalls: calls,
        toolResults: results,
      });
    }

    for (const orphan of orphanTools) {
      const mapped = toContextTool(orphan);
      turns.push({
        turn: orphan.turn,
        assistantText: "(Resumed task after restart; inspecting page state.)",
        toolCalls: [mapped.call],
        toolResults: [mapped.result],
      });
    }

    // Collect pending steering messages not yet consumed by an LLM turn.
    const pendingOwnerMessages: string[] = [];
    const liveQueue = this.pendingSteeringByTask.get(taskId) ?? [];
    for (const item of liveQueue) {
      if (!this.consumedSteeringIds.has(item.id)) {
        pendingOwnerMessages.push(item.content);
      }
    }

    if (pendingOwnerMessages.length === 0 && taskMessages.length > 0) {
      const lastLoopCreatedAt = loopCalls[loopCalls.length - 1]?.createdAt;
      const askAnswerSet = new Set(
        toolCalls
          .filter((tc) => tc.toolName === "ask_user")
          .map((tc) => String(tc.resultJson?.answer ?? ""))
      );
      for (const m of taskMessages) {
        if (m.role !== "owner") continue;
        if (this.consumedSteeringIds.has(m.id)) continue;
        if (askAnswerSet.has(m.content.trim())) continue;
        if (!lastLoopCreatedAt || m.createdAt > lastLoopCreatedAt) {
          pendingOwnerMessages.push(m.content);
        }
      }
    }

    return { turns, pendingOwnerMessages, latestSnapshot };
  }

  private markSteeringConsumed(taskId: string, consumedTexts: string[]): void {
    if (consumedTexts.length === 0) return;
    const queue = this.pendingSteeringByTask.get(taskId);
    if (!queue) return;
    for (const item of queue) {
      this.consumedSteeringIds.add(item.id);
    }
    this.pendingSteeringByTask.delete(taskId);
  }

  private async retrieveTurnMemory(
    task: TaskRecord,
    turn: number,
    settings: AppSettings,
    snapshot: Snapshot,
    lastStepFailed: boolean,
    samePageTurns: number,
    previousSignature: PageSignature | null,
    onSignature: (sig: PageSignature) => void
  ): Promise<string | undefined> {
    if (!settings.memoryEnabled || !this.retriever || !this.signatureBuilder) {
      return undefined;
    }

    const signature = await this.signatureBuilder.build({
      snapshot,
      goal: task.goal,
      lastStepFailed,
      samePageTurns,
      previousSignature,
    });
    onSignature(signature);

    const retrieval = await this.retriever.retrieveForTurn({
      taskId: task.id,
      turn,
      signature,
      budgetTokens: settings.retrievalTokenBudget,
    });

    this.emit({
      type: "retrieval",
      taskId: task.id,
      turn,
      signature: retrieval.signature,
      packedCount: retrieval.items.length,
      totalTokens: retrieval.totalTokens,
      cacheHit: retrieval.cacheHit,
      at: this.now().getTime(),
    });

    if (retrieval.items.length === 0) {
      return undefined;
    }
    return retrieval.items
      .map((item) => `[${item.kind}] ${item.text}`)
      .join("\n");
  }

  private async getCurrentSnapshotForGate(url: string): Promise<Snapshot> {
    const values = Array.from(this.snapshotCache.values());
    const latest = values[values.length - 1];
    if (latest && latest.url === url) {
      return latest;
    }
    return {
      url,
      title: "",
      elements: [],
    };
  }

  private async buildSignatureForState(
    task: TaskRecord,
    snapshot: Snapshot,
    url: string,
    lastStepFailed: boolean,
    samePageTurns: number
  ): Promise<PageSignature> {
    if (this.signatureBuilder) {
      return this.signatureBuilder.build({
        snapshot,
        goal: task.goal,
        lastStepFailed,
        samePageTurns,
      });
    }
    return buildFallbackSignature(url, task.goal, snapshot);
  }

  /** The owner's saved details, which the leak rules keep out of URLs and page fields. */
  private async ownerFacts(): Promise<PersonaFact[]> {
    return (await this.persona?.getStatedFacts()) ?? [];
  }

  private async safeEngineUrl(): Promise<string> {
    try {
      return await this.engine.url();
    } catch {
      return "";
    }
  }

  private emitStep(
    taskId: string,
    turn: number,
    index: number,
    step: Step,
    ok: boolean,
    status: "ok" | "failed" | "outcome_unknown",
    ms: number,
    error?: string
  ): void {
    this.emit({
      type: "step",
      taskId,
      turn,
      index,
      step,
      ok,
      status,
      ms,
      ...(error ? { error } : {}),
      at: this.now().getTime(),
    });
  }
}
