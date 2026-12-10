import type { Step } from "../../model/types";

/** What a run_script script can call. Nothing else is reachable from inside the sandbox. */
export type PrimitiveName = "search" | "decide" | "read" | "open" | "observe" | "act" | "seek" | "note" | "waitFor" | "sleep";

/** A primitive the runner answers with an existing tool handler (`sleep` never leaves the sandbox). */
export type HostPrimitive = Exclude<PrimitiveName, "sleep">;

export interface PrimitiveSpec {
  /** Positional parameter names, in call order: `open(url)` gives `{ url }`. */
  params: readonly string[];
  /** Allowed while a `parallel()` is running. */
  readOnly: boolean;
  /** Opens pages (in the browser or through read_page): refused until the task has searched (search-first rule). */
  needsSearch: boolean;
}

export interface HostPrimitiveSpec extends PrimitiveSpec {
  /** `tool_calls.tool_name` of the child row, which is also the handler that runs it. */
  toolName: "web_search" | "web_decide" | "read_page" | "act" | "observe" | "seek" | "reason" | "wait_for";
  /** The handler's input, from the script's arguments. */
  toolInput: (args: Record<string, unknown>) => Record<string, unknown>;
}

/** One table drives the sandbox globals, dispatch, the read-only check and the search-first rule. */
export const PRIMITIVES: { readonly [N in HostPrimitive]: HostPrimitiveSpec } & { readonly sleep: PrimitiveSpec } = {
  search: {
    params: ["queries"],
    readOnly: true,
    needsSearch: false,
    toolName: "web_search",
    toolInput: ({ queries }) => ({ queries: Array.isArray(queries) ? queries : [queries] }),
  },
  decide: {
    params: ["question", "options"],
    readOnly: true,
    needsSearch: false,
    toolName: "web_decide",
    toolInput: ({ question, options }) => {
      const o = (options && typeof options === "object" ? options : {}) as Record<string, unknown>;
      const criteria = o.criteria && typeof o.criteria === "object" ? o.criteria : undefined;
      return {
        state: o.state ?? "",
        questions: {
          answer: {
            type: o.type ?? (criteria ? "choice" : "noul"),
            instructions: String(question ?? ""),
            ...(criteria ? { criteria } : {}),
          },
        },
      };
    },
  },
  read: {
    params: ["urls", "objective", "opts"],
    readOnly: true,
    needsSearch: true,
    toolName: "read_page",
    toolInput: ({ urls, objective, opts }) => {
      // read(urls, { full }) is read(urls, undefined, { full }).
      const o = (opts ?? (objective && typeof objective === "object" ? objective : {})) as Record<string, unknown>;
      return {
        urls: Array.isArray(urls) ? urls : [urls],
        ...(typeof objective === "string" ? { objective } : {}),
        ...(o.full === true ? { full: true } : {}),
        ...(o.fresh === true ? { fresh: true } : {}),
      };
    },
  },
  open: {
    params: ["url"],
    readOnly: false,
    needsSearch: true,
    toolName: "act",
    toolInput: ({ url }) => ({ steps: [{ action: "navigate", url: String(url ?? "") }] }),
  },
  observe: { params: [], readOnly: true, needsSearch: true, toolName: "observe", toolInput: () => ({}) },
  act: { params: ["steps"], readOnly: false, needsSearch: true, toolName: "act", toolInput: ({ steps }) => ({ steps }) },
  seek: {
    params: ["goal", "maxMoves"],
    readOnly: false,
    needsSearch: true,
    toolName: "seek",
    toolInput: ({ goal, maxMoves }) => ({ goal, ...(maxMoves !== undefined ? { maxMoves } : {}) }),
  },
  note: {
    params: ["item", "result"],
    readOnly: false,
    needsSearch: false,
    toolName: "reason",
    toolInput: ({ item, result }) => ({ kind: "checked", text: String(item ?? ""), result: String(result ?? "") }),
  },
  waitFor: {
    params: ["opts"],
    readOnly: true,
    needsSearch: true,
    toolName: "wait_for",
    toolInput: ({ opts }) => (opts && typeof opts === "object" ? { ...(opts as Record<string, unknown>) } : {}),
  },
  sleep: { params: ["ms"], readOnly: false, needsSearch: false },
};

/** What the runner hands the sandbox. The sandbox knows nothing else about the runner. */
export interface ScriptHost {
  call(name: HostPrimitive, args: Record<string, unknown>): Promise<PrimitiveReply>;
}

export type PrimitiveReply =
  | { kind: "ok"; toolCallId: string; text: string; isError: boolean; data: Record<string, unknown> | null }
  /** The script ends here: nothing after this call runs. */
  | { kind: "stop"; stop: ScriptStop };

export type ScriptStop =
  | { status: "paused_for_approval"; toolCallId: string; step: Step; reason: string }
  | { status: "blocked"; toolCallId: string; step: Step; reason: string }
  | { status: "needs_handoff"; toolCallId: string; reason: string }
  | { status: "cancelled" };

export type ScriptOutcome =
  /** `valueText`: the returned value as JSON, cut to the result limit with a note. */
  | { status: "ok"; valueText: string }
  | ScriptStop
  | { status: "error" | "timeout" | "call_cap" | "memory"; message: string };

export interface ScriptCallRecord {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  text: string;
}

export interface ScriptRunResult {
  outcome: ScriptOutcome;
  /** Child calls that ran, in the order they finished. */
  calls: ScriptCallRecord[];
  /** Primitive calls the script made, refused ones and sleeps included. */
  primitiveCount: number;
  /** The same calls by primitive name. */
  primitives: Partial<Record<PrimitiveName, number>>;
  /** Time from start to the outcome (calls still running are waited for after). */
  ms: number;
  /** The limits it ran under, to show how much of them it used. */
  limits: { wallMs: number; maxCalls: number };
}

export interface ScriptLimits {
  wallMs: number;
  maxCalls: number;
  memoryBytes: number;
  maxResultChars: number;
  maxParallel: number;
  maxSleepMs: number;
}

export const DEFAULT_SCRIPT_LIMITS: ScriptLimits = {
  wallMs: 90_000,
  maxCalls: 40,
  memoryBytes: 64 * 1024 * 1024,
  maxResultChars: 8_000,
  maxParallel: 4,
  maxSleepMs: 5_000,
};
