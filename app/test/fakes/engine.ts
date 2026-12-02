import type { Engine, SnapshotOptions } from "../../src/adapters/engine/Engine";
import type {
  PageElement,
  PageFacts,
  TargetFacts,
  Snapshot,
  Step,
  StepOutcome,
} from "../../src/model/types";

/** Scripted page definition used by `FakeEngine`. */
export interface ScriptedPage {
  title?: string;
  elements: PageElement[];
  pageText?: string;
  hasSensitiveValue?: boolean;
  redactedFields?: string[];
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

  private currentUrl: string;
  private readonly history: string[] = [];
  private pages: Record<string, ScriptedPage>;
  private transitions: Record<string, string>;
  private stepHandler?: FakeStepHandler;
  private viewportSize: { width: number; height: number };
  private screenshotBytes: Buffer;
  private targetFactsByName: Record<string, TargetFacts | Error>;
  private pageFactsValue: PageFacts | null | Error;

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
    };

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

    for (const step of steps) {
      const clonedStep = structuredClone(step);
      this.ran.push(clonedStep);

      if (this.stepHandler) {
        const custom = await this.stepHandler(clonedStep, this.currentUrl);
        if (custom) {
          outcomes.push(custom);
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
