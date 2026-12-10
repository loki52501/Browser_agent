import type { NewTabReport, Step, StepOutcome, TabView } from "../../model/types";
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

function tabText(tab: TabView): string {
  return `${tab.url}${tab.title ? ` "${tab.title}"` : ""}`;
}

/**
 * What happened to a tab a step opened, for the step's outcome line. `canSwitch`: the reader has
 * the `tab` step (the lead), so an unclear case says how to go back.
 */
export function describeNewTab(report: NewTabReport, canSwitch = true): string {
  const { tab, opener } = report;
  switch (report.reason) {
    case "blank":
      return "new tab closed (it stayed blank)";
    case "duplicate":
      return `new tab closed (same page as this one): ${tab.url}`;
    case "ad_host":
      return `new tab closed (ad host ${report.detail ?? ""}): ${tab.url}`;
    case "gate_refused":
      return `new tab closed (refused: ${report.detail ?? "blocked origin"})`;
    case "opened_for_this":
      return `opened a new tab; now in tab ${tab.n}: ${tabText(tab)}`;
    case "auth_popup":
      return `opened a sign-in pop-up; now in tab ${tab.n}: ${tabText(tab)} (back to tab ${opener.n} when it closes)`;
    case "unclear":
      return (
        `both tabs changed; now in the new tab ${tab.n}: ${tabText(tab)}; tab ${opener.n} is now ${tabText(opener)}` +
        (canSwitch ? `. To go back use act {"action":"tab","op":"back"} (or "close" to close this tab)` : "")
      );
  }
}
