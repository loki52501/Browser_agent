import type { LegacyToolName, ToolName } from "../../model/types";

const TOOL_NAMES: readonly ToolName[] = [
  "observe",
  "act",
  "reason",
  "reinforce",
  "recall",
  "ask_user",
  "hand_off",
  "finish",
  "web_search",
  "web_decide",
  "read_page",
  "run_helpers",
  "send_message",
  "seek",
  "compose",
  "run_script",
  "wait_for",
];

/** Tools from before the primitives, mapped to the primitive that replaces them. */
const LEGACY_TOOL_NAMES: Readonly<Record<LegacyToolName, ToolName>> = {
  look: "observe",
  note: "reason",
  navigate: "act",
  run_skill: "act",
};

/** The primitive-era name for a tool name, legacy names included; null when unknown. */
export function canonicalToolName(name: string): ToolName | null {
  if ((TOOL_NAMES as readonly string[]).includes(name)) return name as ToolName;
  if (Object.prototype.hasOwnProperty.call(LEGACY_TOOL_NAMES, name)) {
    return LEGACY_TOOL_NAMES[name as LegacyToolName];
  }
  return null;
}

/** True for a tool call that reads the page: `observe`, or the legacy `look`. */
export function isObserveTool(name: string): boolean {
  return canonicalToolName(name) === "observe";
}
