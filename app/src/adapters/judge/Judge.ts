import type { PageType, Snapshot, Step } from "../../model/types";

/** Before/after page context for evaluating whether an executed step succeeded. */
export type JudgeStepOutcomeInput = {
  intent: string;
  before: Snapshot;
  after: Snapshot;
};

/** Classifier and outcome-judgment adapter (slot for rule-based judge now or Jev later). */
export interface JudgeAdapter {
  classifyPageType(snapshot: Snapshot): Promise<PageType>;
  doesStepPay(step: Step, snapshot: Snapshot): Promise<boolean>;
  didStepSucceed(
    input: JudgeStepOutcomeInput
  ): Promise<{ succeeded: boolean; reason: string }>;
}
