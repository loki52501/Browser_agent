import type { LlmAdapter, LlmJsonResponse } from "../adapters/llm/Llm";
import type {
  ApprovalRecord,
  CompletionVerdict,
  FinishClaim,
  FinishEvidenceItem,
  TaskRecord,
  TerminalTaskStatus,
  ToolCallRecord,
} from "../model/types";
import { isObserveTool } from "./primitives/toolNames";

const GATED_INTENT_PATTERN =
  /\b(pay|order|purchase|buy|checkout|send|submit)\b/i;

/** "do not buy anything", "without buying", "never pay": intents the owner ruled out. */
const NEGATED_INTENT_PATTERN =
  /\b(do\s+not|don'?t|dont|never|without|not\s+to|no\s+need\s+to)\s+(\w+\s+){0,2}?(pay(ing)?|order(ing)?|purchas(e|ing)|buy(ing)?|checkout|check\s+out|send(ing)?|submit(ting)?|book(ing)?)\b/gi;

/** "send me the answer", "text me", "on Telegram": delivery to the owner (send_message), not a gated action. */
const SELF_DELIVERY_PATTERN =
  /\b(send|text|message|email|mail|ping)\s+(it\s+|this\s+|that\s+|them\s+)?(to\s+)?me\b|\bsend\s+(the\s+|my\s+)?(answer|answers|result|results|summary|details|info|information|update|link|links)\b|\b(on|via|over|through)\s+(telegram|the\s+panel)\b/gi;

/** True when the text asks for a gated action, ignoring the ones it rules out and sends to the owner. */
function asksForGatedAction(text: string): boolean {
  return GATED_INTENT_PATTERN.test(text.replace(NEGATED_INTENT_PATTERN, " ").replace(SELF_DELIVERY_PATTERN, " "));
}

export const COMPLETION_VERDICT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: {
      type: "string",
      enum: ["met", "not_met", "cannot_tell"],
    },
    reason: {
      type: "string",
    },
  },
  required: ["verdict", "reason"],
};

export const SECOND_OPINION_SYSTEM = [
  "You are an independent completion verifier for a browser assistant task.",
  "You receive only the current date and time in the owner's time zone (now), the owner's goal, success criteria, claimed status and summary, cited evidence quotes, checked items, and the final observed page view.",
  "Each evidence item names the tool of the call it cites (tool) and the pages that call read (urls).",
  "Your verdict judges the claimed status, based strictly on the provided evidence, checked items and final page view.",
  'For a "done" claim, return verdict "met" only if the evidence and final page view clearly show the success criteria were met.',
  'For a "done" claim, return verdict "not_met" if the criteria are clearly not satisfied, contradicted by the final page view, or missing key requirements.',
  'For a "done" claim, return verdict "cannot_tell" if the evidence is ambiguous or insufficient to confirm either way.',
  'A "could_not" claim says the agent could not meet the success criteria, so unmet criteria alone do not make the claim wrong.',
  'For a "could_not" claim, return verdict "met" if the evidence, checked items or final page view show the agent tried and was stopped, such as by a block, an expired hand-off or approval, a page that would not load, or nothing found after a real search.',
  'For a "could_not" claim, return verdict "not_met" if the evidence or final page view shows the goal was in fact achieved or reachable, or if the summary names a path the agent did not try.',
  'For a "could_not" claim, return verdict "cannot_tell" if the evidence does not show what stopped the agent.',
  'Evidence with source "screenshot" is the agent\'s description of a screenshot that code confirmed was taken on that page (seat maps and other drawn content have no text). Treat it as observed unless the page view or other evidence contradicts it.',
  "Evidence citing run_helpers quotes reports from helper agents that browsed other pages in their own browsers; the final page view will not show those pages.",
  "Evidence citing read_page quotes page text read without the browser; the final page view will not show those pages.",
  "Keep reason concise and factual.",
].join(" ");

/** Input parameters for two-stage task completion verification. */
export interface VerifyCompletionInput {
  task: TaskRecord;
  claim: FinishClaim;
  toolCalls: ToolCallRecord[];
  approvals: ApprovalRecord[];
  llm: LlmAdapter;
  maxRejections?: number;
  model?: string;
  /** The runner's clock; the checker gets its date and weekday to judge "today". */
  now?: Date;
  /** The owner's IANA zone, so "today" is the owner's day. Default UTC. */
  timeZone?: string;
}

/** Outcome returned by two-stage task completion verification. */
export type VerifyCompletionResult =
  | {
      accepted: true;
      terminalStatus: Extract<
        TerminalTaskStatus,
        "done" | "unconfirmed" | "could_not"
      >;
      summary: string;
      reason: string;
      llmResponse?: LlmJsonResponse<CompletionVerdict>;
    }
  | {
      accepted: false;
      rejectionReason: string;
      llmResponse?: LlmJsonResponse<CompletionVerdict>;
    };

/**
 * "Tuesday, 8 December 2026 at 20:30 GMT-5 (America/New_York)": the owner's "now", for the lead
 * and the finish check. The zone is a canonicalTimeZone result (config.ts).
 */
export function formatOwnerNow(at: Date, timeZone: string): string {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at);
  return `${local} (${timeZone})`;
}

/** The id an evidence item cites, without the "[toolCallId: …]" wrapper the model may copy. */
function citedId(item: FinishEvidenceItem): string {
  return item.toolCallId.trim().replace(/^\[?toolCallId:\s*/i, "").replace(/\]$/, "");
}

/** Pages a stored call read: read_page's reads, search result urls, an observe or act's page, and those of run_script's primitives. */
function pagesRead(call: ToolCallRecord, calls: readonly ToolCallRecord[]): string[] {
  const result = (call.resultJson ?? {}) as {
    reads?: Array<{ url?: unknown; status?: unknown }>;
    urls?: unknown[];
    snapshot?: { url?: unknown };
    urlAfter?: unknown;
  };
  const urls = [
    ...(Array.isArray(result.reads) ? result.reads.filter((r) => r?.status === "read").map((r) => r.url) : []),
    ...(Array.isArray(result.urls) ? result.urls : []),
    result.snapshot?.url,
    result.urlAfter,
    ...calls.filter((c) => c.parentToolCallId === call.id).flatMap((c) => pagesRead(c, calls)),
  ];
  return [...new Set(urls.filter((u): u is string => typeof u === "string" && u.length > 0))];
}

function normalizeWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function quoteAppearsInToolCall(quote: string, toolCall: ToolCallRecord): boolean {
  const normalizedQuote = normalizeWhitespace(quote);
  if (normalizedQuote.length === 0) {
    return false;
  }

  const normalizedText = normalizeWhitespace(toolCall.resultText);
  if (normalizedText.includes(normalizedQuote)) {
    return true;
  }

  const serializedJson = JSON.stringify(toolCall.resultJson ?? {});
  return normalizeWhitespace(serializedJson).includes(normalizedQuote);
}

function validateEvidenceItems(
  claim: FinishClaim,
  toolCallById: ReadonlyMap<string, ToolCallRecord>
): string | null {
  for (const item of claim.evidence) {
    const trimmedQuote = item.quote.trim();
    if (trimmedQuote.length === 0) {
      return `Evidence for criterion "${item.criterion}" has an empty quote.`;
    }

    const callId = citedId(item);
    const citedCall = toolCallById.get(callId);
    if (!citedCall) {
      return `Evidence for criterion "${item.criterion}" cites unknown toolCallId "${item.toolCallId}". Use the id shown as [toolCallId: …] at the top of a tool result.`;
    }

    if (item.source === "screenshot") {
      // A fact seen only in a screenshot cannot be quoted from text: the cited call must
      // be an observe that actually had a screenshot. The second-opinion check sees the
      // description and the page text, and the run's screenshots stay stored for review.
      const isObserve =
        citedCall.toolName === "observe" || citedCall.toolName === "look" || citedCall.toolName === "seek";
      if (!isObserve || !citedCall.screenshotPath) {
        return `Screenshot evidence for criterion "${item.criterion}" must cite an observe that had a screenshot; tool call "${callId}" has none.`;
      }
      continue;
    }

    if (!quoteAppearsInToolCall(trimmedQuote, citedCall)) {
      return `Quoted evidence "${trimmedQuote}" was not found in the stored result of tool call "${item.toolCallId}".`;
    }
  }
  return null;
}

function hasPostApprovalLook(
  taskToolCalls: readonly ToolCallRecord[],
  approvals: readonly ApprovalRecord[],
  taskId: string
): boolean {
  const usedApprovals = approvals.filter(
    (a) => a.taskId === taskId && a.status === "used"
  );
  if (usedApprovals.length === 0) {
    return false;
  }

  return usedApprovals.some((approval) => {
    const gatedIdx = approval.toolCallId
      ? taskToolCalls.findIndex((tc) => tc.id === approval.toolCallId)
      : -1;
    const usedAtMs = approval.usedAt ? Date.parse(approval.usedAt) : NaN;

    return taskToolCalls.some((tc, idx) => {
      if (!isObserveTool(tc.toolName)) {
        return false;
      }
      if (gatedIdx >= 0) {
        if (idx <= gatedIdx) {
          return false;
        }
        if (!Number.isNaN(usedAtMs)) {
          return Date.parse(tc.createdAt) >= usedAtMs;
        }
        return true;
      }
      if (Number.isNaN(usedAtMs)) {
        return false;
      }
      return Date.parse(tc.createdAt) > usedAtMs;
    });
  });
}

function validateCheckedRefs(
  claim: FinishClaim,
  task: TaskRecord
): string | null {
  if (task.checkpoint.checked.length === 0) {
    return 'Cannot claim "could_not" without any checked items recorded. Use note (kind: "checked") first.';
  }

  const hasCheckedRefs = Boolean(claim.checkedRefs && claim.checkedRefs.length > 0);
  const hasEvidence = claim.evidence.length > 0;
  if (!hasCheckedRefs && !hasEvidence) {
    return 'Claiming "could_not" requires checkedRefs or evidence pointing to checked items or tool calls.';
  }

  if (claim.checkedRefs && claim.checkedRefs.length > 0) {
    for (const ref of claim.checkedRefs) {
      const normalizedRef = normalizeWhitespace(ref).toLowerCase();
      if (normalizedRef.length === 0) {
        return "checkedRefs must not contain empty references.";
      }
      const matched = task.checkpoint.checked.some((entry) => {
        const itemNorm = normalizeWhitespace(entry.item).toLowerCase();
        return (
          itemNorm === normalizedRef ||
          itemNorm.includes(normalizedRef) ||
          normalizedRef.includes(itemNorm)
        );
      });
      if (!matched) {
        return `checkedRef "${ref}" does not match any recorded checked item.`;
      }
    }
  }

  return null;
}

function extractLatestPageView(
  taskToolCalls: readonly ToolCallRecord[]
): string | null {
  for (let i = taskToolCalls.length - 1; i >= 0; i -= 1) {
    const tc = taskToolCalls[i];
    if (!isObserveTool(tc.toolName)) {
      continue;
    }
    if (tc.resultText.trim().length > 0) {
      return tc.resultText;
    }
    if (tc.resultJson) {
      return JSON.stringify(tc.resultJson);
    }
  }
  return null;
}

/** The criteria the claim is checked against: the lead's notes, or the owner's goal when it noted none. */
function criteriaToCheck(task: TaskRecord): string[] {
  const noted = task.checkpoint.criteria.filter((c) => c.trim().length > 0);
  return noted.length > 0 ? noted : [`Fully answer the owner's request: ${task.goal}`];
}

function runCodeChecks(
  task: TaskRecord,
  claim: FinishClaim,
  taskToolCalls: readonly ToolCallRecord[],
  approvals: readonly ApprovalRecord[]
): string | null {
  const criteria = criteriaToCheck(task);

  if (task.checkpoint.inflightStep !== null) {
    return "An in-flight browser step has not been resolved yet. Use look to verify the current page state before calling finish.";
  }

  const hasUnknownOutcome = taskToolCalls.some(
    (tc) => tc.resultJson?.status === "outcome_unknown"
  );
  if (hasUnknownOutcome) {
    return "A previous browser step has outcome_unknown. Use look to verify and resolve its outcome before calling finish.";
  }

  const toolCallById = new Map<string, ToolCallRecord>(
    taskToolCalls.map((tc) => [tc.id, tc])
  );

  if (claim.status === "done") {
    if (claim.evidence.length === 0) {
      return 'Claiming "done" requires at least one evidence item linking a criterion to a stored tool call quote.';
    }

    const evidenceError = validateEvidenceItems(claim, toolCallById);
    if (evidenceError) {
      return evidenceError;
    }

    // A look-up task never commits anything, so it needs no used approval to be done.
    const involvesGatedAction =
      task.scope !== "lookup" &&
      (asksForGatedAction(task.goal) || criteria.some((c) => asksForGatedAction(c)));

    if (
      involvesGatedAction &&
      !hasPostApprovalLook(taskToolCalls, approvals, task.id)
    ) {
      return "Goal or criteria involve a gated action (pay/order/purchase/send/submit), but no used approval followed by a look page view was recorded.";
    }
    return null;
  }

  const checkedError = validateCheckedRefs(claim, task);
  if (checkedError) {
    return checkedError;
  }

  if (claim.evidence.length > 0) {
    const evidenceError = validateEvidenceItems(claim, toolCallById);
    if (evidenceError) {
      return evidenceError;
    }
  }

  return null;
}

function buildUnconfirmedSummary(claim: FinishClaim, reason: string): string {
  const base = claim.summary.trim();
  const detail = reason.trim();
  if (!base && !detail) {
    return "Task outcome could not be confirmed.";
  }
  if (!base) {
    return `Unconfirmed: ${detail}`;
  }
  if (!detail) {
    return `Unconfirmed: ${base}`;
  }
  return `Unconfirmed: ${base} (Not confirmed: ${detail})`;
}

/**
 * Runs §6 two-stage completion verification: deterministic code checks followed by
 * an isolated second-opinion LLM check that sees only goal, criteria, evidence,
 * checked items, and the final page view.
 */
export async function verifyTaskCompletion(
  input: VerifyCompletionInput
): Promise<VerifyCompletionResult> {
  const { task, claim, toolCalls, approvals, llm } = input;
  const maxRejections = input.maxRejections ?? 2;
  const taskToolCalls = toolCalls.filter((tc) => tc.taskId === task.id);

  const codeFailure = runCodeChecks(task, claim, taskToolCalls, approvals);
  if (codeFailure !== null) {
    return {
      accepted: false,
      rejectionReason: codeFailure,
    };
  }

  const finalPageView = extractLatestPageView(taskToolCalls);
  const verificationPayload = {
    now: formatOwnerNow(input.now ?? new Date(), input.timeZone ?? "UTC"),
    goal: task.goal,
    criteria: criteriaToCheck(task),
    summary: claim.summary,
    evidence: claim.evidence.map((item) => {
      const call = taskToolCalls.find((tc) => tc.id === citedId(item));
      return { ...item, tool: call?.toolName, urls: call ? pagesRead(call, taskToolCalls) : [] };
    }),
    checked: task.checkpoint.checked,
    finalPageView,
  };

  const llmResponse = await llm.completeJson<CompletionVerdict>({
    purpose: "completion_check",
    model: input.model,
    system: SECOND_OPINION_SYSTEM,
    prompt: `Claimed status: ${claim.status}\n${JSON.stringify(verificationPayload, null, 2)}`,
    schemaName: "CompletionVerdict",
    schema: COMPLETION_VERDICT_SCHEMA,
    effort: "low",
    maxTokens: 512,
  });

  const verdict = llmResponse.data;
  if (verdict.verdict === "met") {
    return {
      accepted: true,
      terminalStatus: claim.status,
      summary: claim.summary,
      reason: verdict.reason,
      llmResponse,
    };
  }

  if (task.checkpoint.finishRejections < maxRejections) {
    return {
      accepted: false,
      rejectionReason: verdict.reason,
      llmResponse,
    };
  }

  return {
    accepted: true,
    terminalStatus: "unconfirmed",
    summary: buildUnconfirmedSummary(claim, verdict.reason),
    reason: verdict.reason,
    llmResponse,
  };
}
