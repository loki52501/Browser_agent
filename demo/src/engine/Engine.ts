import type { Snapshot, Step, StepOutcome } from "../types";

export interface Engine {
  start(): Promise<void>;
  stop(): Promise<void>;
  open(url: string): Promise<void>;
  snapshot(): Promise<Snapshot>;
  act(steps: Step[]): Promise<StepOutcome[]>;
  url(): Promise<string>;
  screenshot(filePath: string): Promise<void>;
}
