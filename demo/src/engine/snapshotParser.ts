import type { PageElement, Step } from "../types";

const AT_FIRST_RE = /^\s*(@e\d+)\s+\[([^\]]+)\]\s+"((?:\\.|[^"\\])*)"(?:\s|:|$)/;
const DASH_RE = /^\s*-\s+([A-Za-z0-9_-]+)\s+"((?:\\.|[^"\\])*)"[^\r\n]*\[[^\]]*\bref=@?(e\d+)\b[^\]]*\]/;
const OPTION_NO_REF_RE = /^\s*-\s+(option)\s+"((?:\\.|[^"\\])*)"(?:\s|:|$)/;

function unescapeName(raw: string): string {
  return raw.replace(/\\(["\\])/g, "$1");
}

export function parseSnapshot(text: string): PageElement[] {
  const elements: PageElement[] = [];
  for (const line of text.split(/\r?\n/)) {
    const atMatch = AT_FIRST_RE.exec(line);
    if (atMatch) {
      elements.push({
        ref: atMatch[1],
        role: atMatch[2],
        name: unescapeName(atMatch[3]),
      });
      continue;
    }

    const dashMatch = DASH_RE.exec(line);
    if (dashMatch) {
      elements.push({
        ref: `@${dashMatch[3]}`,
        role: dashMatch[1],
        name: unescapeName(dashMatch[2]),
      });
      continue;
    }

    const optMatch = OPTION_NO_REF_RE.exec(line);
    if (optMatch) {
      elements.push({
        ref: "",
        role: optMatch[1],
        name: unescapeName(optMatch[2]),
      });
    }
  }
  return elements;
}

export function resolveStep(
  elements: PageElement[],
  step: Step,
): { ref: string } | { error: string } {
  if (step.action !== "click" && step.action !== "fill" && step.action !== "select") {
    return { error: `step action "${step.action}" does not target a DOM ref` };
  }
  const matches = elements.filter((el) => el.ref && el.role === step.role && el.name === step.name);
  if (step.nth && step.nth >= 1) {
    const picked = matches[step.nth - 1];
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
