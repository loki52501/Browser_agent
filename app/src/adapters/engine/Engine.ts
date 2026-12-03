import type { PageFacts, Snapshot, Step, StepOutcome, TargetFacts } from "../../model/types";
import type { ViewFacts } from "./pageView";

/** Options for capturing a browser page snapshot. */
export type SnapshotOptions = {
  query?: string;
  includeScreenshot?: boolean;
  screenshotPath?: string;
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
}
