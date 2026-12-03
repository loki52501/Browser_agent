import type { Step, StepOutcome } from "../../model/types";
import { formatStepSummary } from "../checkpoint";

/** The step as the agent reads it in an outcome line: `click "Go"`, `navigate <url>`, `press Enter`. */
function stepLabel(step: Step): string {
  switch (step.action) {
    case "click":
    case "fill":
    case "select":
      return `${step.action} "${step.name}"${step.nth !== undefined ? ` #${step.nth}` : ""}`;
    default:
      return formatStepSummary(step);
  }
}

/**
 * One line saying what a step did (§6 idea 2): `ok click "Go" → went to <url>`,
 * `→ page changed`, `→ no change`, or `failed: <error>`. `changed` is true when the URL
 * moved or the DOM changed, even for a failed step, so the page view can follow it.
 */
export function describeOutcome(
  step: Step,
  before: { url: string },
  after: { url: string; mutations: number },
  outcome: StepOutcome,
): { line: string; changed: boolean } {
  const urlChanged = after.url !== before.url;
  const changed = urlChanged || after.mutations > 0;
  if (!outcome.ok) {
    return { line: `failed: ${outcome.error?.trim() || stepLabel(step)}`, changed };
  }
  const result = urlChanged ? `went to ${after.url}` : changed ? "page changed" : "no change";
  return { line: `ok ${stepLabel(step)} → ${result}`, changed };
}
