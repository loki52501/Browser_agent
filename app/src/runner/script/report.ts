import type { ScriptOutcome, ScriptRunResult } from "./types";

/** The run_script result the lead reads; its primitives follow as stubs in the context. */
export function formatScriptResult(purpose: string, result: ScriptRunResult): string {
  const head = `run_script ${result.outcome.status} after ${result.primitiveCount} primitive call${result.primitiveCount === 1 ? "" : "s"}${purpose ? `: ${purpose}` : ""}`;
  return `${head}\n${outcomeText(result.outcome)}`;
}

/** Stops and failures are errors for the turn count; a pause or hand-off is the lead's next step. */
export function scriptOutcomeIsError(outcome: ScriptOutcome): boolean {
  switch (outcome.status) {
    case "ok":
    case "paused_for_approval":
    case "needs_handoff":
    case "cancelled":
      return false;
    default:
      return true;
  }
}

function outcomeText(outcome: ScriptOutcome): string {
  switch (outcome.status) {
    case "ok":
      return `Returned: ${outcome.valueText}`;
    case "paused_for_approval":
      return `Stopped before a step that needs the owner's approval (${outcome.reason}). Not run: ${JSON.stringify(outcome.step)}. Nothing after it ran. To go ahead, run exactly this step with act; the owner is asked to approve it there.`;
    case "blocked":
      return `Stopped: a step was blocked (${outcome.reason}). Not run: ${JSON.stringify(outcome.step)}. Nothing after it ran.`;
    case "needs_handoff":
      return `Stopped: the page needs the owner (${outcome.reason}). Call hand_off so the owner can solve it, then continue. Nothing after it ran.`;
    case "cancelled":
      return "Stopped: the task was cancelled.";
    default:
      return `${outcome.message} Only the calls listed below ran.`;
  }
}
