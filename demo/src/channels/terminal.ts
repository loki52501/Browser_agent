import { createInterface } from "node:readline";
import type { Approvals } from "../approvals";
import type { EventBus } from "../events";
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
    if (lower === "y" || lower === "yes" || lower === "approve") {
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
  bus: EventBus;
}): void {
  const { runner, approvals, bus } = deps;

  bus.on((event) => {
    if (event.type === "approval-requested") {
      console.log(`Approval needed: ${event.summary} — reply y/n`);
    }
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("line", (line) => {
    const pending = approvals.pending();
    const parsed = interpret(line, pending !== null);

    switch (parsed.kind) {
      case "ignore":
        return;
      case "approve":
        if (pending && approvals.resolve(pending.approvalId, "approve")) {
          console.log("Approved.");
        }
        return;
      case "cancel":
        if (pending && approvals.resolve(pending.approvalId, "cancel")) {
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
