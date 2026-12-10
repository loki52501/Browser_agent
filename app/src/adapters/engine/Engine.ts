import type {
  Clickability,
  InputKind,
  LoadingSign,
  ProgressSnapshot,
  OwnTabView,
  PageFacts,
  PageStateRaw,
  SettleResult,
  Snapshot,
  Step,
  StepOutcome,
  TargetFacts,
  TypeTextResult,
} from "../../model/types";
import type { ViewFacts } from "./pageView";

/** Options for capturing a browser page snapshot. */
export type SnapshotOptions = {
  query?: string;
  includeScreenshot?: boolean;
  screenshotPath?: string;
  /**
   * "always": take a screenshot (reason "asked"); "auto": take one only when the text view
   * cannot show the page; "never": none. When absent, `includeScreenshot` decides as before.
   * A page with a sensitive value never gets a screenshot, whatever the mode.
   */
  screenshot?: "always" | "auto" | "never";
  /** The last click landed on something other than its target; "auto" then adds a screenshot. */
  lastClickCovered?: boolean;
};

/** A gate probe's answer: `value` is null when unknown, and `reason` then says why. */
export interface ProbeResult<T> {
  value: T | null;
  /** Short code such as "snapshot-failed", "not-resolved", "no-box", "eval-failed", "unparsable", "schema", "aborted". */
  reason?: string;
  /** The CLI's stderr or the resolver's message, trimmed. */
  detail?: string;
}

export interface ProbeOptions {
  /** Aborted when the caller stops waiting; the probe sends no further commands. */
  signal?: AbortSignal;
}

/** Browser automation engine adapter (e.g. agent-browser or test fake). */
export interface Engine {
  start(): Promise<void>;
  stop(): Promise<void>;
  open(url: string): Promise<void>;
  snapshot(opts?: SnapshotOptions): Promise<Snapshot>;
  act(steps: Step[]): Promise<StepOutcome[]>;
  url(): Promise<string>;
  screenshot(filePath: string): Promise<void>;
  screenshotBuffer?(): Promise<Buffer>;
  viewport?(): Promise<{ width: number; height: number }>;
  mouseClick?(x: number, y: number): Promise<void>;
  mouseWheel?(deltaY: number): Promise<void>;
  insertText?(text: string): Promise<void>;
  pressKey?(key: string): Promise<void>;
  reload?(): Promise<void>;
  goBack?(): Promise<void>;
  /** Read facts about the element a step would act on; null when unknown. */
  describeTarget?(step: Step): Promise<TargetFacts | null>;
  /** Read page-level payment facts; null when the probe failed. */
  pageFacts?(): Promise<PageFacts | null>;
  /** describeTarget with the reason when it has no answer. */
  probeTarget?(step: Step, opts?: ProbeOptions): Promise<ProbeResult<TargetFacts>>;
  /** pageFacts with the reason when it has no answer. */
  probePage?(opts?: ProbeOptions): Promise<ProbeResult<PageFacts>>;
  /** Open pop-ups and visual signals of the page as shown, with the reason when it has no answer. */
  probeView?(opts?: ProbeOptions): Promise<ProbeResult<ViewFacts>>;
  /**
   * Facts about the element under a page point (CSS px), read directly with no snapshot;
   * `matchedName` then says whether its text matches `describe`.
   */
  probePoint?(point: { x: number; y: number }, describe: string, opts?: ProbeOptions): Promise<ProbeResult<TargetFacts>>;
  /**
   * Facts for the compact page view: one page-state probe plus one `snapshot -i`, joined by
   * ref, with sensitive values redacted. Its refs are the newest, as after `snapshot()`.
   */
  pageState?(opts?: ProbeOptions): Promise<ProbeResult<PageStateRaw>>;
  /**
   * One in-page settle: returns after `quietMs` with no DOM change and no fresh request, at
   * most `maxMs`, or `loadingMaxMs` while the document loads; says whether the last step
   * started anything (new address, new requests, page loading).
   */
  settle?(opts: { quietMs: number; maxMs: number; loadingMaxMs: number }): Promise<SettleResult>;
  /** Signs that main content or an open pop-up is still loading; header, footer, nav, aside and ads left out. */
  loadingSigns?(): Promise<LoadingSign[]>;
  /** Address, loading signs, open requests and a visible-text fingerprint; `found` says which of `find` is on the page. */
  progress?(find?: readonly string[]): Promise<ProgressSnapshot>;
  /**
   * Would a click on the step's target land on it: shown, enabled, in the viewport, not covered.
   * When off-screen or covered it scrolls the target to the centre and checks once more.
   * Answers ok when it cannot tell, so the click runs as before. `act` runs it before every click.
   */
  checkClickable?(step: Step): Promise<Clickability>;
  /**
   * Types `value` into the step's field with real key events (the last character as a key
   * press), follows the focus into an overlay input, and reads the value back.
   */
  typeText?(step: Step, value: string): Promise<TypeTextResult>;
  /** Native select or date/time input: sets the value directly (input and change fire). False for other kinds. */
  setValueDirect?(step: Step, value: string): Promise<boolean>;
  /** The kind of input the step's target is ("other" when unknown). */
  inputKind?(step: Step): Promise<InputKind>;
  /** Answers the open page dialog with the browser's dialog command, never page script. */
  dialog?(answer: { accept: boolean; text?: string }): Promise<void>;
  /**
   * The page dialog open now, read from the browser (not page script): `open` false when
   * none is; null when the status cannot be read.
   */
  dialogStatus?(): Promise<{ open: boolean; message: string } | null>;
  /** The tabs this session started in or opened and kept, still open. */
  ownTabs?(): Promise<OwnTabView[]>;
  /** Task end: back to the session's first tab; close the other tabs it opened (only those). */
  releaseTabs?(): Promise<void>;
}
