import type { Step } from "./types";

const APPROVAL_PATTERN = /\b(pay|place order|buy now|confirm (order|payment))\b/i;

export function needsApproval(step: Step): boolean {
  return step.action === "click" && APPROVAL_PATTERN.test(step.name);
}

export function approvalSummary(step: Step, url: string): string {
  return `About to click "${step.name}" on ${new URL(url).host}`;
}
