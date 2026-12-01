import type { Snapshot, Step, StepOutcome } from "../types";

export interface Engine {
  start(): Promise<void>;
  stop(): Promise<void>;
  open(url: string): Promise<void>;
  snapshot(): Promise<Snapshot>;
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
}
