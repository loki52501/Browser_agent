/**
 * Tables the screens read: the CATS layers, the span kinds, the roles. Values mirror app/src
 * (imported there as values, here as types), so the compiler checks every key.
 */
import type { LlmPurposeTag, ModelCapabilities, ModelRole, SPAN_KINDS, SpanKind, SpanLayer } from "../api/types";

export const PRODUCT = { architecture: "CATS", monitor: "CATScan", console: "CATS Console" } as const;

export type CatsLayer = "channel" | "ai" | "tools" | "store";

export interface LayerMeta {
  label: string;
  letter: string;
  /** CSS custom property holding the layer's hue. */
  color: string;
  blurb: string;
}

export const LAYERS: Record<SpanLayer, LayerMeta> = {
  channel: { label: "Channel", letter: "C", color: "var(--l-channel)", blurb: "how a request comes in and the answer goes out" },
  ai: { label: "AI", letter: "A", color: "var(--l-ai)", blurb: "every model call" },
  tools: { label: "Tools", letter: "T", color: "var(--l-tools)", blurb: "what the AI can do" },
  store: { label: "Store", letter: "S", color: "var(--l-store)", blurb: "what the app knows" },
  owner: { label: "Waiting for you", letter: "", color: "var(--saffron)", blurb: "approvals, hand-offs and questions" },
  runner: { label: "Runner glue", letter: "", color: "var(--glue)", blurb: "the loop's own work between calls" },
};

export const CATS_ORDER: CatsLayer[] = ["channel", "ai", "tools", "store"];
export const ALL_LAYERS: SpanLayer[] = ["channel", "ai", "tools", "store", "owner", "runner"];

/** Mirror of SPAN_KINDS in app/src/model/telemetry.ts; `satisfies` fails the build if they drift. */
export const KIND_LAYER = {
  "channel.in": "channel",
  "channel.out": "channel",
  "channel.edge": "channel",
  call: "channel",
  task: "runner",
  turn: "runner",
  llm: "ai",
  tool: "tools",
  script: "tools",
  helper: "tools",
  "seek.move": "tools",
  gate: "tools",
  engine: "tools",
  web: "tools",
  wait: "owner",
} as const satisfies typeof SPAN_KINDS & Record<SpanKind, SpanLayer>;

/** Mirror of ROLE_OF_PURPOSE in app/src/model/providers.ts. */
export const ROLE_OF_PURPOSE: Record<LlmPurposeTag, ModelRole> = {
  loop: "orchestrator",
  scope: "orchestrator",
  "helper.turn": "helper",
  "seek.move": "seek",
  "compose.entities": "compose",
  "compose.write": "compose",
  "compose.check": "compose",
  completion_check: "checker",
  "episode.task": "memory",
  "episode.conversation": "memory",
  learning: "memory",
  safety_check: "memory",
};

export function roleOf(purpose: string): ModelRole | "other" {
  return (ROLE_OF_PURPOSE as Record<string, ModelRole>)[purpose] ?? "other";
}

export interface RoleMeta {
  label: string;
  does: string;
  /** Capabilities a model must have to take this role. */
  needs: Array<keyof ModelCapabilities>;
}

export const ROLES: Record<ModelRole, RoleMeta> = {
  orchestrator: { label: "Orchestrator", does: "plans each turn and calls the tools", needs: ["tools"] },
  helper: { label: "Helper", does: "works one site in its own tab", needs: ["tools"] },
  seek: { label: "Seek", does: "fast screen loop that finds one thing on a page", needs: ["tools"] },
  compose: { label: "Compose", does: "writes the spoken and written answer", needs: [] },
  checker: { label: "Finish checker", does: "checks the claimed answer against your goal", needs: [] },
  memory: { label: "Memory", does: "episodes, learning and the safety filter", needs: [] },
};

export const ROLE_ORDER: ModelRole[] = ["orchestrator", "helper", "seek", "compose", "checker", "memory"];

/** Fixed series colours per role (validated for colour-blind separation in both themes). */
export function roleColor(role: string): string {
  return (ROLE_ORDER as string[]).includes(role) ? `var(--r-${role})` : "var(--glue)";
}

export function roleLabel(role: string): string {
  return ROLES[role as ModelRole]?.label ?? role;
}

const CAPABILITY_WORD: Record<keyof ModelCapabilities, string> = {
  tools: "call tools",
  vision: "read screenshots",
  jsonSchema: "return JSON by schema",
  effort: "take an effort setting",
};

/** Why a model cannot take a role, or null when it can. The server refuses the same way. */
export function roleRefusal(role: ModelRole, model: { id: string; capabilities: ModelCapabilities }): string | null {
  const missing = ROLES[role].needs.filter((c) => !model.capabilities[c]);
  if (missing.length === 0) return null;
  return `${model.id} can't ${missing.map((c) => CAPABILITY_WORD[c]).join(" or ")}, so it can't be the ${ROLES[role].label.toLowerCase()}.`;
}

export type Tone = "done" | "needs" | "failed" | "neutral" | "running";

/** Status words, from task statuses and span statuses, to the three colours the owner already knows. */
export function toneOf(status: string): Tone {
  switch (status) {
    case "done":
    case "ok":
    case "completed":
    case "sent":
    case "approved":
    case "found":
      return "done";
    case "waiting_user":
    case "waiting_approval":
    case "paused_for_approval":
    case "needs_handoff":
    case "approval":
    case "blocked":
    case "stalled":
    case "queued":
      return "needs";
    case "failed":
    case "error":
    case "timeout":
    case "refused":
    case "denied":
    case "call_cap":
    case "memory":
      return "failed";
    case "running":
      return "running";
    default:
      return "neutral";
  }
}
