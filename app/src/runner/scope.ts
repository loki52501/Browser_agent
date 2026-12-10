import { z } from "zod";
import type { LlmAdapter } from "../adapters/llm/Llm";
import type { TaskScope } from "../model/types";

export interface ScopeDecision {
  scope: TaskScope;
  confident: boolean;
}

export const SCOPE_SYSTEM_PROMPT = [
  "You classify one message from the owner of a browser assistant.",
  "Answer lookup when the message only asks to check, find, compare, show, list or tell something.",
  "Answer action when it asks to buy, book, order, reserve, pay, send, post, sign up, delete, cancel or change anything, or when it approves going ahead with such a step.",
  "The message may include the assistant's question that the owner's reply answers; judge the reply together with that question.",
  "If you are not sure, answer action with confident set to false.",
].join("\n");

const SCOPE_SCHEMA = {
  type: "object",
  properties: {
    scope: { enum: ["lookup", "action"] },
    confident: { type: "boolean" },
  },
  required: ["scope", "confident"],
  additionalProperties: false,
} as const;

const ScopeAnswer = z.object({
  scope: z.enum(["lookup", "action"]),
  confident: z.boolean(),
});

const FALLBACK: ScopeDecision = { scope: "action", confident: false };

/**
 * Classifies the owner's message as a read-only "lookup" or a side-effecting
 * "action". Only a confident lookup stays a lookup; any failure, malformed
 * answer, or unsure lookup falls back to action.
 */
export async function classifyScope(
  llm: LlmAdapter,
  ownerText: string,
  opts?: { model?: string; question?: string | null },
): Promise<ScopeDecision> {
  let raw: unknown;
  const question = opts?.question?.trim();
  const prompt = question
    ? `Question: ${question}\nOwner's reply: ${ownerText}`
    : ownerText;
  try {
    const response = await llm.completeJson<unknown>({
      purpose: "scope",
      model: opts?.model,
      system: SCOPE_SYSTEM_PROMPT,
      prompt,
      schemaName: "task_scope",
      schema: SCOPE_SCHEMA as unknown as Record<string, unknown>,
      effort: "low",
      maxTokens: 64,
    });
    raw = response.data;
  } catch {
    return { ...FALLBACK };
  }

  const parsed = ScopeAnswer.safeParse(raw);
  if (!parsed.success) return { ...FALLBACK };
  const { scope, confident } = parsed.data;
  if (scope === "lookup" && confident) return { scope: "lookup", confident: true };
  if (scope === "action") return { scope: "action", confident };
  return { ...FALLBACK };
}
