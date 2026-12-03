import type { PageElement, StepExpect } from "../../model/types";

/** Text compared without case and with runs of spaces folded. */
function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/** A `/…/flags` pattern as a RegExp; null when not wrapped in slashes or not a valid pattern. */
function asRegex(pattern: string): RegExp | null {
  const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
  if (!m) return null;
  try {
    return new RegExp(m[1], m[2]);
  } catch {
    return null;
  }
}

function urlMatches(pattern: string, url: string): boolean {
  const re = asRegex(pattern);
  return re ? re.test(url) : url.includes(pattern);
}

function textOnPage(needle: string, text: string, elements: PageElement[]): boolean {
  const n = norm(needle);
  if (!n) return true;
  return norm(text).includes(n) || elements.some((e) => norm(e.name).includes(n));
}

/**
 * Checks what the agent said a step would bring about, against the page after the step
 * settled. Every field given must hold; `missing` names each one that does not.
 * `url`: substring, or a regex in `/…/`. `appears`: an element by role and name (case and
 * spacing ignored), or text in the visible text or an element name. `text`: case-insensitive
 * substring of the visible text.
 */
export function checkExpectation(
  expect: StepExpect,
  state: { url: string; elements: PageElement[]; text: string },
): { met: true } | { met: false; missing: string } {
  const missing: string[] = [];
  if (expect.url !== undefined && !urlMatches(expect.url, state.url)) {
    missing.push(`url "${expect.url}" not reached (now ${state.url})`);
  }
  if (expect.appears) {
    const a = expect.appears;
    if ("role" in a) {
      const role = norm(a.role);
      const name = norm(a.name);
      if (!state.elements.some((e) => norm(e.role) === role && norm(e.name) === name)) {
        missing.push(`${a.role} "${a.name}" did not appear`);
      }
    } else if (!textOnPage(a.text, state.text, state.elements)) {
      missing.push(`text "${a.text}" did not appear`);
    }
  }
  if (expect.text !== undefined && !norm(state.text).includes(norm(expect.text))) {
    missing.push(`text "${expect.text}" not on the page`);
  }
  return missing.length === 0 ? { met: true } : { met: false, missing: missing.join("; ") };
}
