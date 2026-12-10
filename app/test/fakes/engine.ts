import type {
  Engine,
  ProbeOptions,
  ProbeResult,
  SnapshotOptions,
} from "../../src/adapters/engine/Engine";
import type {
  Clickability,
  InputKind,
  LoadingSign,
  ProgressSnapshot,
  SettleResult,
  PageElement,
  PageFacts,
  PageStateRaw,
  PopupSummary,
  ScreenshotReason,
  TargetFacts,
  Snapshot,
  Step,
  StepOutcome,
  TypeTextResult,
} from "../../src/model/types";

/** Scripted page definition used by `FakeEngine`. */
export interface ScriptedPage {
  title?: string;
  elements: PageElement[];
  pageText?: string;
  hasSensitiveValue?: boolean;
  redactedFields?: string[];
  /** What a `screenshot: "auto"` snapshot finds on this page (empty or absent: no screenshot). */
  autoScreenshotReasons?: ScreenshotReason[];
  popups?: PopupSummary[];
  /** What `pageState()` returns on this page; absent: built from the elements and page text. */
  pageState?: PageStateRaw;
  /** What `loadingSigns()` finds on this page (absent: none). */
  loadingSigns?: LoadingSign[];
  /** What `progress()` sees, by call; the last entry repeats (absent: built from the page). */
  progress?: Array<Omit<ProgressSnapshot, "url" | "found"> & { text?: string }>;
}

/** Optional dynamic handler invoked for each step in `FakeEngine.act`. */
export type FakeStepHandler = (
  step: Step,
  currentUrl: string
) => StepOutcome | Promise<StepOutcome> | void | Promise<void>;

/** Configuration for `FakeEngine`. */
export interface FakeEngineOptions {
  initialUrl?: string;
  pages?: Record<string, ScriptedPage>;
  transitions?: Record<string, string>;
  stepHandler?: FakeStepHandler;
  viewport?: { width: number; height: number };
  screenshotBytes?: Buffer;
  targetFacts?: Record<string, TargetFacts | Error>;
  pageFacts?: PageFacts | null | Error;
  /** What `probePoint` reads under any point (absent or null: no facts, reason "not-resolved"). */
  pointFacts?: TargetFacts | Error | null;
  /** PNG pixels of the screenshots this engine takes (default 1280 x 800). */
  screenshotSize?: { width: number; height: number };
  /** What successive `settle()` calls return; once used up, a quiet settle with nothing started. */
  settleResults?: SettleResult[];
  /** What `checkClickable` says per target name (absent: ok). */
  clickability?: Record<string, Clickability>;
  /** What `inputKind` says per target name (absent: "text"). */
  inputKinds?: Record<string, InputKind>;
  /** What `typeText` returns per target name (absent: ok, read back as typed). */
  typeResults?: Record<string, TypeTextResult>;
  /** `dialogStatus()` cannot read the browser's dialog state (returns null). */
  dialogStatusFails?: boolean;
}

const DEFAULT_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function extractPath(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    return parsed.pathname;
  } catch {
    return urlStr;
  }
}

function extractPathAndQuery(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return urlStr;
  }
}

/**
 * In-memory `Engine` implementation supporting scripted pages,
 * action transitions, query-filtered snapshots, and low-level portal controls.
 */
export class FakeEngine implements Engine {
  public started = false;
  public startCount = 0;
  public stopCount = 0;
  public reloadCount = 0;
  public readonly ran: Step[] = [];
  public readonly screenshots: string[] = [];
  public readonly mouseClicks: Array<{ x: number; y: number }> = [];
  public readonly mouseWheels: number[] = [];
  public readonly insertedTexts: string[] = [];
  public readonly pressedKeys: string[] = [];
  public readonly describeTargetCalls: Step[] = [];
  public pageFactsCalls = 0;
  public readonly snapshotCalls: SnapshotOptions[] = [];
  public pageStateCalls = 0;
  public readonly probePointCalls: Array<{ point: { x: number; y: number }; describe: string }> = [];
  public readonly settleCalls: Array<{ quietMs: number; maxMs: number; loadingMaxMs: number }> = [];
  public loadingSignsCalls = 0;
  public progressCalls = 0;
  public readonly checkClickableCalls: Step[] = [];
  public readonly typed: Array<{ step: Step; value: string }> = [];
  public readonly setDirect: Array<{ step: Step; value: string }> = [];
  public readonly dialogAnswers: Array<{ accept: boolean; text?: string }> = [];
  /** The native page dialog open now (set by a step outcome's `dialog`, or by a test); null: none. */
  public openDialog: string | null = null;
  private readonly dialogStatusFails: boolean;
  private readonly clickabilityByName: Record<string, Clickability>;
  private readonly inputKindsByName: Record<string, InputKind>;
  private readonly typeResultsByName: Record<string, TypeTextResult>;
  private readonly settleResults: SettleResult[];

  private currentUrl: string;
  private readonly history: string[] = [];
  private pages: Record<string, ScriptedPage>;
  private transitions: Record<string, string>;
  private stepHandler?: FakeStepHandler;
  private viewportSize: { width: number; height: number };
  private screenshotBytes: Buffer;
  private targetFactsByName: Record<string, TargetFacts | Error>;
  private pageFactsValue: PageFacts | null | Error;
  private pointFactsValue: TargetFacts | Error | null;
  private screenshotSize: { width: number; height: number };

  constructor(options: FakeEngineOptions = {}) {
    this.currentUrl = options.initialUrl ?? "about:blank";
    this.pages = options.pages ? structuredClone(options.pages) : {};
    this.transitions = options.transitions ? { ...options.transitions } : {};
    this.stepHandler = options.stepHandler;
    this.viewportSize = options.viewport
      ? { ...options.viewport }
      : { width: 1280, height: 800 };
    this.screenshotBytes = options.screenshotBytes ?? DEFAULT_PNG_BYTES;
    this.targetFactsByName = options.targetFacts ?? {};
    this.pageFactsValue = options.pageFacts === undefined ? null : options.pageFacts;
    this.pointFactsValue = options.pointFacts ?? null;
    this.settleResults = options.settleResults ? structuredClone(options.settleResults) : [];
    this.clickabilityByName = options.clickability ? structuredClone(options.clickability) : {};
    this.inputKindsByName = options.inputKinds ? { ...options.inputKinds } : {};
    this.typeResultsByName = options.typeResults ? structuredClone(options.typeResults) : {};
    this.dialogStatusFails = options.dialogStatusFails === true;
    this.screenshotSize = options.screenshotSize
      ? { ...options.screenshotSize }
      : { width: 1280, height: 800 };
  }

  /** Adds or replaces a scripted page at `urlOrPath`. */
  setPage(urlOrPath: string, page: ScriptedPage): void {
    this.pages[urlOrPath] = structuredClone(page);
  }

  /** Registers a transition rule `"path|role|name" -> nextPathOrUrl`. */
  setTransition(key: string, nextPathOrUrl: string): void {
    this.transitions[key] = nextPathOrUrl;
  }

  /** Replaces the dynamic step handler. */
  setStepHandler(handler?: FakeStepHandler): void {
    this.stepHandler = handler;
  }

  async start(): Promise<void> {
    this.started = true;
    this.startCount += 1;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stopCount += 1;
  }

  async open(url: string): Promise<void> {
    this.navigateTo(url);
  }

  async url(): Promise<string> {
    return this.currentUrl;
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<Snapshot> {
    this.snapshotCalls.push({ ...opts });
    const page = this.resolvePage(this.currentUrl);
    let elements = page.elements.map((el) => ({ ...el }));

    if (opts.query && opts.query.trim().length > 0) {
      const q = opts.query.trim().toLowerCase();
      elements = elements.filter(
        (el) =>
          el.name.toLowerCase().includes(q) ||
          el.role.toLowerCase().includes(q) ||
          el.ref.toLowerCase().includes(q)
      );
    }

    const snap: Snapshot = {
      url: this.currentUrl,
      title: page.title ?? "",
      elements,
      ...(page.pageText !== undefined ? { pageText: page.pageText } : {}),
      ...(page.hasSensitiveValue !== undefined
        ? { hasSensitiveValue: page.hasSensitiveValue }
        : {}),
      ...(page.redactedFields !== undefined
        ? { redactedFields: [...page.redactedFields] }
        : {}),
      ...(page.popups && page.popups.length > 0
        ? { popups: structuredClone(page.popups) }
        : {}),
    };

    if (opts.screenshot !== undefined) {
      const reasons: ScreenshotReason[] =
        opts.screenshot === "always"
          ? ["asked"]
          : opts.screenshot === "auto"
            ? [
                ...(page.autoScreenshotReasons ?? []),
                ...(opts.lastClickCovered ? (["click-covered"] as const) : []),
              ]
            : [];
      if (reasons.length === 0 || page.hasSensitiveValue) return snap;
      snap.screenshotBase64 = this.screenshotBytes.toString("base64");
      snap.screenshotReasons = reasons;
      snap.screenshotSize = { ...this.screenshotSize };
      snap.viewport = { ...this.viewportSize };
      if (opts.screenshotPath) snap.screenshotPath = opts.screenshotPath;
      return snap;
    }

    if (opts.includeScreenshot) {
      snap.screenshotBase64 = this.screenshotBytes.toString("base64");
    }
    if (opts.screenshotPath) {
      snap.screenshotPath = opts.screenshotPath;
    }

    return snap;
  }

  async act(steps: Step[]): Promise<StepOutcome[]> {
    const outcomes: StepOutcome[] = [];

    for (const [index, step] of steps.entries()) {
      const clonedStep = structuredClone(step);
      // As the real engine: a covered or disabled click is refused before it runs.
      const check = clonedStep.action === "click" ? this.clickabilityByName[clonedStep.name] : undefined;
      if (check && !check.ok && (check.reason === "covered" || check.reason === "disabled")) {
        const error =
          check.reason === "covered"
            ? `covered by "${check.coveredBy}"`
            : `${(clonedStep as { role: string }).role} "${(clonedStep as { name: string }).name}" is disabled`;
        outcomes.push({ step: clonedStep, ok: false, status: "failed", error, ms: 0 });
        for (const rest of steps.slice(index + 1)) {
          outcomes.push({ step: structuredClone(rest), ok: false, status: "failed", error: "skipped after earlier failure", ms: 0 });
        }
        break;
      }
      this.ran.push(clonedStep);

      if (this.stepHandler) {
        const custom = await this.stepHandler(clonedStep, this.currentUrl);
        if (custom) {
          outcomes.push(custom);
          if (custom.dialog) this.openDialog = custom.dialog.message;
          if (custom.ok) {
            this.applyBuiltInStepEffects(clonedStep);
          }
          continue;
        }
      }

      this.applyBuiltInStepEffects(clonedStep);
      outcomes.push({
        step: clonedStep,
        ok: true,
        status: "ok",
        ms: 1,
      });
    }

    return outcomes;
  }

  async describeTarget(step: Step): Promise<TargetFacts | null> {
    this.describeTargetCalls.push(structuredClone(step));
    const name = "name" in step ? step.name : "";
    const facts = this.targetFactsByName[name];
    if (facts instanceof Error) throw facts;
    return facts ? structuredClone(facts) : null;
  }

  async probePoint(
    point: { x: number; y: number },
    describe: string,
    _opts?: ProbeOptions
  ): Promise<ProbeResult<TargetFacts>> {
    this.probePointCalls.push({ point: { ...point }, describe });
    if (this.pointFactsValue instanceof Error) throw this.pointFactsValue;
    return this.pointFactsValue
      ? { value: structuredClone(this.pointFactsValue) }
      : { value: null, reason: "not-resolved" };
  }

  async pageState(_opts?: ProbeOptions): Promise<ProbeResult<PageStateRaw>> {
    this.pageStateCalls += 1;
    const page = this.resolvePage(this.currentUrl);
    if (page.pageState) return { value: structuredClone(page.pageState) };
    const facts = this.pageFactsValue;
    const money = facts instanceof Error || facts === null ? null : facts.moneyInPlay;
    const blocks: PageStateRaw["blocks"] = [];
    for (const el of page.elements.filter((e) => e.scope === "popup")) {
      blocks.push({ region: "popup", kind: "control", ref: el.ref, role: el.role, name: el.name });
    }
    if (page.pageText) blocks.push({ region: "main", kind: "text", text: page.pageText });
    for (const el of page.elements.filter((e) => e.scope !== "popup")) {
      blocks.push({ region: "main", kind: "control", ref: el.ref, role: el.role, name: el.name });
    }
    return {
      value: {
        url: this.currentUrl,
        title: page.title ?? "",
        openRequests: 0,
        dialogs: [],
        loadErrors: [],
        blocks,
        scriptHosts: [],
        loadingSigns: [],
        moneyInPlay: money,
        ...(page.hasSensitiveValue ? { hasSensitiveValue: true } : {}),
      },
    };
  }

  async settle(opts: { quietMs: number; maxMs: number; loadingMaxMs: number }): Promise<SettleResult> {
    this.settleCalls.push({ ...opts });
    return (
      this.settleResults.shift() ?? {
        quietMs: opts.quietMs,
        tookMs: opts.quietMs,
        started: { urlChanged: false, requests: 0, loading: false },
        mutations: 0,
      }
    );
  }

  async loadingSigns(): Promise<LoadingSign[]> {
    this.loadingSignsCalls += 1;
    return structuredClone(this.resolvePage(this.currentUrl).loadingSigns ?? []);
  }

  async progress(find: readonly string[] = []): Promise<ProgressSnapshot> {
    const page = this.resolvePage(this.currentUrl);
    const timeline = page.progress ?? [];
    const scripted = timeline[Math.min(this.progressCalls++, timeline.length - 1)];
    const text = scripted?.text ?? page.pageText ?? "";
    return {
      url: this.currentUrl,
      signs: structuredClone(scripted?.signs ?? page.loadingSigns ?? []),
      inflight: scripted?.inflight ?? 0,
      textLength: scripted?.textLength ?? text.length,
      textHash: scripted?.textHash ?? text,
      found: find.map((f) => text.toLowerCase().includes(f.toLowerCase())),
    };
  }

  async checkClickable(step: Step): Promise<Clickability> {
    this.checkClickableCalls.push(structuredClone(step));
    const name = "name" in step ? step.name : "";
    return structuredClone(this.clickabilityByName[name] ?? { ok: true });
  }

  async typeText(step: Step, value: string): Promise<TypeTextResult> {
    this.typed.push({ step: structuredClone(step), value });
    const name = "name" in step ? step.name : "";
    return structuredClone(this.typeResultsByName[name] ?? { ok: true, readBack: value });
  }

  async setValueDirect(step: Step, value: string): Promise<boolean> {
    const kind = await this.inputKind(step);
    if (kind !== "native_select" && kind !== "native_date") return false;
    this.setDirect.push({ step: structuredClone(step), value });
    return true;
  }

  async inputKind(step: Step): Promise<InputKind> {
    const name = "name" in step ? step.name : "";
    return this.inputKindsByName[name] ?? "text";
  }

  async dialog(answer: { accept: boolean; text?: string }): Promise<void> {
    this.dialogAnswers.push({ ...answer });
    this.openDialog = null;
  }

  async dialogStatus(): Promise<{ open: boolean; message: string } | null> {
    if (this.dialogStatusFails) return null;
    return { open: this.openDialog !== null, message: this.openDialog ?? "" };
  }

  async pageFacts(): Promise<PageFacts | null> {
    this.pageFactsCalls += 1;
    if (this.pageFactsValue instanceof Error) throw this.pageFactsValue;
    return this.pageFactsValue === null ? null : structuredClone(this.pageFactsValue);
  }

  async screenshot(filePath: string): Promise<void> {
    this.screenshots.push(filePath);
  }

  async screenshotBuffer(): Promise<Buffer> {
    return Buffer.from(this.screenshotBytes);
  }

  async viewport(): Promise<{ width: number; height: number }> {
    return { ...this.viewportSize };
  }

  async mouseClick(x: number, y: number): Promise<void> {
    this.mouseClicks.push({ x, y });
  }

  async mouseWheel(deltaY: number): Promise<void> {
    this.mouseWheels.push(deltaY);
  }

  async insertText(text: string): Promise<void> {
    this.insertedTexts.push(text);
  }

  async pressKey(key: string): Promise<void> {
    this.pressedKeys.push(key);
  }

  async reload(): Promise<void> {
    this.reloadCount += 1;
  }

  async goBack(): Promise<void> {
    const prev = this.history.pop();
    if (prev !== undefined) {
      this.currentUrl = prev;
    }
  }

  private resolvePage(urlStr: string): ScriptedPage {
    const pathAndQuery = extractPathAndQuery(urlStr);
    const pathname = extractPath(urlStr);
    return (
      this.pages[urlStr] ??
      this.pages[pathAndQuery] ??
      this.pages[pathname] ?? { title: "", elements: [] }
    );
  }

  private navigateTo(target: string): void {
    const resolved = this.resolveTargetUrl(target);
    if (this.currentUrl && this.currentUrl !== "about:blank") {
      this.history.push(this.currentUrl);
    }
    this.currentUrl = resolved;
  }

  private resolveTargetUrl(target: string): string {
    if (
      target.startsWith("http://") ||
      target.startsWith("https://") ||
      target.startsWith("about:")
    ) {
      return target;
    }
    if (
      this.currentUrl.startsWith("http://") ||
      this.currentUrl.startsWith("https://")
    ) {
      try {
        return new URL(target, this.currentUrl).toString();
      } catch {
        return target;
      }
    }
    return target;
  }

  private applyBuiltInStepEffects(step: Step): void {
    if (step.action === "navigate") {
      this.navigateTo(step.url);
      return;
    }
    if (step.action === "back") {
      const prev = this.history.pop();
      if (prev !== undefined) {
        this.currentUrl = prev;
      }
      return;
    }
    if (
      step.action === "click" ||
      step.action === "fill" ||
      step.action === "select"
    ) {
      const pathAndQuery = extractPathAndQuery(this.currentUrl);
      const pathname = extractPath(this.currentUrl);
      const next =
        this.transitions[`${this.currentUrl}|${step.role}|${step.name}`] ??
        this.transitions[`${pathAndQuery}|${step.role}|${step.name}`] ??
        this.transitions[`${pathname}|${step.role}|${step.name}`] ??
        this.transitions[`*|${step.role}|${step.name}`];
      if (next !== undefined) {
        this.navigateTo(next);
      }
    }
  }
}
