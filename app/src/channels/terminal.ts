import { createInterface } from "node:readline";
import type {
  ApprovalLevel,
  UserId,
  TaskEvent,
} from "../model/types";
import type {
  Runner,
  RunnerStatus,
  SubmitMessageResult,
} from "../runner/Runner";
import type {
  ChannelApprovalPrompt,
  ChannelHandoffPrompt,
  ChannelSendOptions,
  ChannelSender,
} from "./Channel";

/** Pending interaction state used to interpret a terminal input line. */
export interface TerminalPendingState {
  pendingApprovalId: string | null;
  pendingApprovalLevel?: ApprovalLevel | null;
  pendingHandoffId: string | null;
  pendingQuestion?: string | null;
}

/** Parsed user intent for a single line entered in the terminal. */
export type TerminalLineIntent =
  | { kind: "ignore" }
  | { kind: "approve_one_tap" }
  | { kind: "deny_one_tap" }
  | { kind: "resume_handoff" }
  | { kind: "cancel_handoff" }
  | { kind: "stop" }
  | { kind: "replay" }
  | { kind: "message"; text: string };

/**
 * Classifies a terminal input line against current pending approvals or handoffs.
 */
export function interpretTerminalLine(
  line: string,
  pending: boolean | TerminalPendingState = false
): TerminalLineIntent {
  const trimmed = line.trim();
  if (trimmed === "") {
    return { kind: "ignore" };
  }

  const lower = trimmed.toLowerCase();
  if (lower === "stop" || lower === "/stop") {
    return { kind: "stop" };
  }

  const state: TerminalPendingState =
    typeof pending === "boolean"
      ? {
          pendingApprovalId: pending ? "pending" : null,
          pendingApprovalLevel: "one_tap",
          pendingHandoffId: null,
        }
      : pending;

  if (state.pendingApprovalId && state.pendingApprovalLevel !== "full") {
    if (lower === "y" || lower === "yes" || lower === "approve") {
      return { kind: "approve_one_tap" };
    }
    if (
      lower === "n" ||
      lower === "no" ||
      lower === "deny" ||
      lower === "cancel"
    ) {
      return { kind: "deny_one_tap" };
    }
  }

  if (state.pendingHandoffId) {
    if (
      lower === "y" ||
      lower === "yes" ||
      lower === "resume" ||
      lower === "done" ||
      lower === "approve"
    ) {
      return { kind: "resume_handoff" };
    }
    if (lower === "n" || lower === "no" || lower === "cancel") {
      return { kind: "cancel_handoff" };
    }
  }

  if (
    lower === "again" ||
    lower === "same again" ||
    lower === "same order again"
  ) {
    return { kind: "replay" };
  }

  return { kind: "message", text: trimmed };
}

/** Formats a `Runner.submitMessage` result into a safe terminal output line. */
function formatSubmitResult(res: SubmitMessageResult): string {
  switch (res.action) {
    case "started_task":
      return "On it.";
    case "queued_task":
      return "Busy with another task — queued yours next.";
    case "injected_to_active":
      return "Got it — passed to the active task.";
    case "answered_question":
      return "Got it — resuming with your answer.";
    case "cancelled":
      return "Cancelled.";
    case "replayed_skill":
      return "On it.";
    case "rejected_secret":
      return res.reason;
    case "replied":
      return res.reply;
  }
}

/**
 * Creates a `ChannelSender` for terminal output used by the outbox dispatcher.
 */
export function createTerminalSender(opts?: {
  out?: (line: string) => void;
}): ChannelSender {
  const out = opts?.out ?? ((line: string) => console.log(line));

  return {
    channel: "terminal",

    isConfigured(): boolean {
      return true;
    },

    async sendText(text: string, _opts?: ChannelSendOptions): Promise<void> {
      out(text);
    },

    async sendApprovalRequest(prompt: ChannelApprovalPrompt): Promise<void> {
      if (prompt.level === "one_tap") {
        out(`Approval needed: ${prompt.summary} — reply y/n`);
        return;
      }
      const suffix = prompt.approvalUrl
        ? `\nApproval page: ${prompt.approvalUrl}`
        : "";
      out(`Security approval required: ${prompt.summary}${suffix}`);
    },

    async sendHandoffRequest(prompt: ChannelHandoffPrompt): Promise<void> {
      out(
        [
          `Verification needed: ${prompt.reason}`,
          `Verification Portal: ${prompt.portalUrl}`,
          'Complete verification in the portal and tap Resume, or type "resume" / "cancel".',
        ].join("\n")
      );
    },
  };
}

/** Dependencies for starting the interactive terminal channel loop. */
export interface StartTerminalDeps {
  runner: Runner;
  /** Whose terminal this is (the owner's). */
  userId: UserId;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  log?: (line: string) => void;
  showEvents?: boolean;
}

/**
 * Processes a single terminal input line against `Runner` without leaking secrets.
 */
export async function handleTerminalLine(
  line: string,
  deps: {
    runner: Runner;
    approvalLevels: ReadonlyMap<string, ApprovalLevel>;
    log: (line: string) => void;
  }
): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  const st: RunnerStatus = await deps.runner.status();
  const pendingApprovalLevel = st.pendingApprovalId
    ? (deps.approvalLevels.get(st.pendingApprovalId) ?? null)
    : null;

  const intent = interpretTerminalLine(trimmed, {
    pendingApprovalId: st.pendingApprovalId,
    pendingApprovalLevel,
    pendingHandoffId: st.pendingHandoffId,
    pendingQuestion: st.pendingQuestion,
  });

  switch (intent.kind) {
    case "ignore":
      return;

    case "approve_one_tap": {
      if (!st.pendingApprovalId) return;
      const ok = await deps.runner.resolveOneTapApproval(
        st.pendingApprovalId,
        "approve"
      );
      deps.log(ok ? "Approved." : "Approval is no longer pending.");
      return;
    }

    case "deny_one_tap": {
      if (!st.pendingApprovalId) return;
      const ok = await deps.runner.resolveOneTapApproval(
        st.pendingApprovalId,
        "deny"
      );
      deps.log(ok ? "Cancelled." : "Approval is no longer pending.");
      return;
    }

    case "resume_handoff": {
      if (!st.pendingHandoffId) return;
      const ok = await deps.runner.resolveHandoff(
        st.pendingHandoffId,
        "resumed"
      );
      deps.log(ok ? "Resumed." : "Handoff is no longer pending.");
      return;
    }

    case "cancel_handoff": {
      if (!st.pendingHandoffId) return;
      const ok = await deps.runner.resolveHandoff(
        st.pendingHandoffId,
        "cancelled"
      );
      deps.log(ok ? "Cancelled." : "Handoff is no longer pending.");
      return;
    }

    case "stop":
    case "replay":
    case "message": {
      const text = intent.kind === "message" ? intent.text : trimmed;
      const res = await deps.runner.submitMessage({
        channel: "terminal",
        text,
      });
      deps.log(formatSubmitResult(res));
      return;
    }
  }
}

/**
 * Starts the interactive stdin/stdout terminal channel wired exclusively to `Runner`.
 */
export function startTerminal(deps: StartTerminalDeps): { stop(): void } {
  const { runner } = deps;
  const log = deps.log ?? ((line: string) => console.log(line));
  const approvalLevels = new Map<string, ApprovalLevel>();
  const sender = createTerminalSender({ out: log });

  const unsub = runner.onEvent((event: TaskEvent) => {
    if (event.type === "approval-requested") {
      approvalLevels.set(event.approvalId, event.level);
      if (deps.showEvents) {
        void sender.sendApprovalRequest?.({
          userId: deps.userId,
          approvalId: event.approvalId,
          taskId: event.taskId,
          level: event.level,
          summary: event.summary,
          approvalUrl: event.approvalUrl,
        });
      }
      return;
    }
    if (event.type === "approval-resolved") {
      approvalLevels.delete(event.approvalId);
      return;
    }
    if (deps.showEvents && event.type === "handoff-requested") {
      void sender.sendHandoffRequest?.({
        userId: deps.userId,
        handoffId: event.handoffId,
        taskId: event.taskId,
        reason: event.reason,
        portalUrl: event.portalUrl,
      });
      return;
    }
    if (deps.showEvents && event.type === "question-asked") {
      log(`Question: ${event.question}`);
    }
  });

  const rl = createInterface({
    input: deps.input ?? process.stdin,
    output: deps.output ?? process.stdout,
  });

  let queue = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue
      .then(() => handleTerminalLine(line, { runner, approvalLevels, log }))
      .catch((err) => {
        log(
          `Terminal error: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  });

  return {
    stop() {
      unsub();
      rl.close();
    },
  };
}
