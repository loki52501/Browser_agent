import { createInterface } from "node:readline";
import type { Approvals } from "../approvals";
import type { EventBus } from "../events";
import type { Handoffs } from "../handoff";
import type { Runner } from "../runner";

export function interpret(
  line: string,
  hasPending: boolean,
): { kind: "approve" | "cancel" | "replay" | "goal" | "ignore"; goal?: string } {
  const trimmed = line.trim();
  if (trimmed === "") {
    return { kind: "ignore" };
  }

  const lower = trimmed.toLowerCase();
  if (hasPending) {
    if (lower === "y" || lower === "yes" || lower === "approve" || lower === "resume" || lower === "done") {
      return { kind: "approve" };
    }
    if (lower === "n" || lower === "no" || lower === "cancel") {
      return { kind: "cancel" };
    }
  }

  if (lower === "again" || lower === "same again" || lower === "same order again") {
    return { kind: "replay" };
  }

  return { kind: "goal", goal: trimmed };
}

export function startTerminal(deps: {
  runner: Runner;
  approvals: Approvals;
  handoffs?: Handoffs;
  bus: EventBus;
}): void {
  const { runner, approvals, handoffs, bus } = deps;

  bus.on((event) => {
    if (event.type === "approval-requested") {
      console.log(`Approval needed: ${event.summary} — reply y/n`);
    } else if (event.type === "handoff-requested") {
      console.log(`Verification needed: ${event.reason}`);
      console.log(`Verification Portal: ${event.portalUrl}`);
      console.log('Complete verification in the portal (or Chrome) and tap Resume, or type "resume" / "cancel".');
    }
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("line", (line) => {
    const pendingApproval = approvals.pending();
    const pendingHandoff = handoffs?.pending() ?? null;
    const parsed = interpret(line, pendingApproval !== null || pendingHandoff !== null);

    switch (parsed.kind) {
      case "ignore":
        return;
      case "approve":
        if (pendingApproval && approvals.resolve(pendingApproval.approvalId, "approve")) {
          console.log("Approved.");
        } else if (pendingHandoff && handoffs?.resolve(pendingHandoff.handoffId, "resumed")) {
          console.log("Resumed.");
        }
        return;
      case "cancel":
        if (pendingApproval && approvals.resolve(pendingApproval.approvalId, "cancel")) {
          console.log("Cancelled.");
        } else if (pendingHandoff && handoffs?.resolve(pendingHandoff.handoffId, "cancelled")) {
          console.log("Cancelled.");
        }
        return;
      case "replay": {
        const res = runner.replay("terminal");
        if ("busy" in res) {
          console.log("Busy with another task.");
        } else if ("none" in res) {
          console.log("Nothing to replay yet.");
        } else {
          console.log("On it.");
        }
        return;
      }
      case "goal": {
        const res = runner.start(parsed.goal!, "terminal");
        if ("busy" in res) {
          console.log("Busy with another task.");
        } else {
          console.log("On it.");
        }
        return;
      }
    }
  });
}
