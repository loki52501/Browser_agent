import type { PageElement, Step } from "../../model/types";

/**
 * Interactive element extracted from a raw snapshot line, with an optional
 * input value when present in the snapshot output.
 */
export interface ParsedPageElement extends PageElement {
  value?: string;
}

const AT_FIRST_RE = /^\s*(@e\d+)\s+\[([^\]]+)\]\s+"((?:\\.|[^"\\])*)"((?:\s|:).*)?$/;
const DASH_RE =
  /^\s*-\s+([A-Za-z0-9_-]+)\s+"((?:\\.|[^"\\])*)"([^\r\n]*\[[^\]]*\bref=@?(e\d+)\b[^\]]*\][^\r\n]*)$/;
const OPTION_NO_REF_RE = /^\s*-\s+(option)\s+"((?:\\.|[^"\\])*)"(?:\s|:|$)/;

const QUOTED_VALUE_RE = /\bvalue="((?:\\.|[^"\\])*)"/;
const BRACKET_VALUE_RE = /\[[^\]]*\bvalue=([^,\]]+)/;
const INPUT_VALUE_ROLES = new Set(["textbox", "searchbox", "spinbutton"]);

function unescapeQuoted(raw: string): string {
  return raw.replace(/\\(["\\])/g, "$1");
}

function extractOptionalValue(role: string, tail: string | undefined): string | undefined {
  if (!tail) return undefined;

  const quotedMatch = QUOTED_VALUE_RE.exec(tail);
  if (quotedMatch) {
    return unescapeQuoted(quotedMatch[1]);
  }

  const bracketMatch = BRACKET_VALUE_RE.exec(tail);
  if (bracketMatch) {
    const raw = bracketMatch[1].trim();
    if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      return unescapeQuoted(raw.slice(1, -1));
    }
    return raw;
  }

  if (INPUT_VALUE_ROLES.has(role)) {
    const afterBrackets = tail.includes("]") ? tail.slice(tail.lastIndexOf("]") + 1) : tail;
    const colonMatch = /^\s*:\s*(.+?)\s*$/.exec(afterBrackets);
    if (colonMatch) {
      return colonMatch[1];
    }
  }

  return undefined;
}

/**
 * Parse raw `agent-browser snapshot -i` output into structured elements.
 */
export function parseSnapshot(text: string): ParsedPageElement[] {
  const elements: ParsedPageElement[] = [];
  for (const line of text.split(/\r?\n/)) {
    const atMatch = AT_FIRST_RE.exec(line);
    if (atMatch) {
      const role = atMatch[2];
      const value = extractOptionalValue(role, atMatch[4]);
      elements.push({
        ref: atMatch[1],
        role,
        name: unescapeQuoted(atMatch[3]),
        ...(value !== undefined ? { value } : {}),
      });
      continue;
    }

    const dashMatch = DASH_RE.exec(line);
    if (dashMatch) {
      const role = dashMatch[1];
      const value = extractOptionalValue(role, dashMatch[3]);
      elements.push({
        ref: `@${dashMatch[4]}`,
        role,
        name: unescapeQuoted(dashMatch[2]),
        ...(value !== undefined ? { value } : {}),
      });
      continue;
    }

    const optMatch = OPTION_NO_REF_RE.exec(line);
    if (optMatch) {
      elements.push({
        ref: "",
        role: optMatch[1],
        name: unescapeQuoted(optMatch[2]),
      });
    }
  }
  return elements;
}

/**
 * Resolve a DOM-targeting step (`click`, `fill`, `select`) to a unique `@eN` ref.
 */
export function resolveStep(
  elements: PageElement[],
  step: Step,
): { ref: string } | { error: string } {
  if (step.action !== "click" && step.action !== "fill" && step.action !== "select") {
    return { error: `step action "${step.action}" does not target a DOM ref` };
  }
  const matches = elements.filter((el) => el.ref && el.role === step.role && el.name === step.name);
  // `nth` is a zero-based match index (the act tool's schema says so).
  if (step.nth !== undefined && Number.isInteger(step.nth) && step.nth >= 0) {
    const picked = matches[step.nth];
    if (!picked) {
      return { error: `not found: ${step.role} "${step.name}" [#${step.nth}]` };
    }
    return { ref: picked.ref };
  }
  if (matches.length === 0) {
    return { error: `not found: ${step.role} "${step.name}"` };
  }
  if (matches.length > 1) {
    return { error: `ambiguous: ${step.role} "${step.name}"` };
  }
  return { ref: matches[0].ref };
}
