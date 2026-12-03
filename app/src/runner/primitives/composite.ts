import type { InputKind, PageElement, Step } from "../../model/types";

/** What the runner knows about the page when it expands a step. */
export interface CompositePage {
  /** The kind of input the step's target is; null when the engine cannot tell. */
  inputKind: InputKind | null;
  elements: PageElement[];
}

/** Most "Next month" clicks a date picker gets before the step fails. */
export const MAX_MONTH_STEPS = 12;

/**
 * Splits a step the engine cannot do in one command into plain steps, each of which the
 * runner sends through the gate on its own (spec §6: code-made clicks are gated too).
 * - `select` on a custom combobox → click the combobox, then click the option.
 * - `pick_date` on a field that is not a native date input → click the field; the runner
 *   then walks the calendar with `nextDatePickerStep`.
 * Everything else, and a native select or date input, returns "engine": the runner sends
 * the step as it is (a native date is set directly). `route` is expanded by the runner,
 * which loads the stored skill.
 */
export function expandComposite(step: Step, page: CompositePage): Step[] | "engine" {
  if (step.action === "select" && page.inputKind === "combobox") {
    return [
      { action: "click", role: step.role, name: step.name, ...(step.nth !== undefined ? { nth: step.nth } : {}) },
      { action: "click", role: "option", name: step.value },
    ];
  }
  if (step.action === "pick_date" && page.inputKind !== "native_date") {
    return [{ action: "click", role: step.role, name: step.name, ...(step.nth !== undefined ? { nth: step.nth } : {}) }];
  }
  return "engine";
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

const DAY_ROLES = new Set(["button", "gridcell", "link", "option", "cell"]);
const NEXT_MONTH_NAME = /^(next|next month|go to next month|next month button|›|»|>|→|chevron right)$/i;

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

/** True when an element name names the date: an ISO date, or day, month (full or 3 letters) and year. */
export function nameMatchesDate(name: string, isoDate: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return false;
  const n = norm(name);
  if (n.includes(isoDate)) return true;
  const year = m[1];
  const monthIdx = Number(m[2]) - 1;
  const day = String(Number(m[3]));
  const month = MONTHS[monthIdx];
  if (!month) return false;
  if (!new RegExp(`\\b${year}\\b`).test(n)) return false;
  const monthRe = new RegExp(`\\b(${month}|${month.slice(0, 3)})\\b`);
  if (!monthRe.test(n)) return false;
  // The day as its own number, with an optional ordinal ending; not the year's digits.
  const withoutYear = n.replace(new RegExp(`\\b${year}\\b`, "g"), " ");
  return new RegExp(`(^|[^0-9])0?${day}(st|nd|rd|th)?([^0-9]|$)`).test(withoutYear);
}

/**
 * The next click on an open date picker: the day itself when it is listed (its name carries
 * the full date), else the picker's "Next month" button; null when neither is there.
 */
export function nextDatePickerStep(isoDate: string, elements: PageElement[]): Step | null {
  const day = elements.find((e) => DAY_ROLES.has(e.role) && nameMatchesDate(e.name, isoDate));
  if (day) return { action: "click", role: day.role, name: day.name };
  const next = elements.find((e) => (e.role === "button" || e.role === "link") && NEXT_MONTH_NAME.test(norm(e.name)));
  if (next) return { action: "click", role: next.role, name: next.name };
  return null;
}

/** True when the page lists an element with this role and name (case and spacing ignored). */
export function hasTarget(elements: PageElement[], role: string, name: string): boolean {
  const r = norm(role);
  const n = norm(name);
  return elements.some((e) => norm(e.role) === r && norm(e.name) === n);
}

/** The element a step names, when it names one by role and name. */
export function stepTarget(step: Step): { role: string; name: string } | null {
  switch (step.action) {
    case "click":
    case "fill":
    case "select":
    case "pick_date":
      return { role: step.role, name: step.name };
    case "scroll":
      return step.target && "role" in step.target ? { role: step.target.role, name: step.target.name } : null;
    default:
      return null;
  }
}
