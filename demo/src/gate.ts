import type { Step } from "./types";

const APPROVAL_PATTERN =
  /\b(pay|place (your )?order|buy now|confirm (order|payment)|complete (purchase|order)|submit order)\b/i;

export function needsApproval(step: Step): boolean {
  return step.action === "click" && APPROVAL_PATTERN.test(step.name);
}

export function approvalSummary(step: Step, url: string): string {
  const label = step.action === "click" ? step.name : step.action;
  return `About to click "${label}" on ${new URL(url).host}`;
}
