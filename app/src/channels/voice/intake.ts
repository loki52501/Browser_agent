import type { PersonaFact } from "../../model/types";

/** One thing a request needs. `remember` items are lasting preferences, saved and reused across calls. */
export interface IntakeItem {
  key: string;
  question: string;
  kind: "required" | "preference";
  default?: string;
  remember: boolean;
}

/** What to ask before a kind of request. Items are in asking order: the first preference matters most. */
export interface Checklist {
  name: string;
  /** Whole words in the request that pick this checklist. */
  match: readonly string[];
  items: readonly IntakeItem[];
}

export const CHECKLISTS: readonly Checklist[] = [
  {
    name: "flight",
    match: ["flight", "flights", "fly", "flying", "airfare", "plane"],
    items: [
      { key: "trip_type", question: "One way or round trip?", kind: "required", remember: false },
      { key: "dates", question: "Which day do you leave, and, for a round trip, which day do you come back?", kind: "required", remember: false },
      { key: "travellers", question: "How many people are flying?", kind: "required", default: "1", remember: false },
      { key: "stops", question: "Nonstop only, or is one stop fine?", kind: "preference", default: "one stop is fine", remember: true },
      { key: "bags", question: "Carry-on only, or a checked bag?", kind: "preference", default: "carry-on only", remember: true },
      { key: "time_of_day", question: "Morning, afternoon or evening?", kind: "preference", default: "any time of day", remember: false },
    ],
  },
  {
    name: "restaurant",
    match: ["restaurant", "restaurants", "table", "dinner", "lunch", "brunch"],
    items: [
      { key: "date_time", question: "What day and time?", kind: "required", remember: false },
      { key: "party_size", question: "How many people?", kind: "required", remember: false },
      { key: "area", question: "Which area?", kind: "preference", default: "near home", remember: false },
      { key: "cuisine_or_budget", question: "Any cuisine or budget in mind?", kind: "preference", default: "any cuisine, mid-range", remember: false },
    ],
  },
  {
    name: "movie tickets",
    match: ["movie", "movies", "film", "cinema", "showtime", "showtimes", "imax"],
    items: [
      { key: "film", question: "Which film?", kind: "required", remember: false },
      { key: "date_time", question: "What day and time?", kind: "required", remember: false },
      { key: "seats", question: "How many seats?", kind: "required", remember: false },
      { key: "seat_area", question: "Where do you like to sit?", kind: "preference", default: "middle rows", remember: false },
      { key: "format", question: "Regular, IMAX or 3D?", kind: "preference", default: "regular", remember: true },
    ],
  },
  {
    name: "store order",
    match: ["order", "groceries", "grocery", "buy", "purchase", "pickup", "delivery"],
    items: [
      { key: "items", question: "What should I get, and how many of each?", kind: "required", remember: false },
      { key: "pickup_or_delivery", question: "Pickup or delivery?", kind: "required", remember: false },
      { key: "substitutions", question: "If something is out, should I pick a close substitute?", kind: "preference", default: "no substitutions", remember: true },
    ],
  },
];

/** The first checklist with a match word in the request, by whole word. */
export function findChecklist(request: string): Checklist | undefined {
  const words = new Set(request.toLowerCase().match(/[a-z]+/g) ?? []);
  return CHECKLISTS.find((list) => list.match.some((w) => words.has(w)));
}

/** An item with its saved value, or none when it must be asked. */
export type FilledItem = IntakeItem & { saved?: string };

/**
 * Fills the checklist from the caller's saved facts. Only `remember` items are filled: one-off
 * details (dates, party size) always come from this request.
 */
export function fillChecklist(list: Checklist, facts: readonly PersonaFact[]): FilledItem[] {
  const saved = new Map(facts.map((f) => [f.key, f.value]));
  return list.items.map((item) => {
    const value = item.remember ? saved.get(item.key) : undefined;
    return value === undefined ? item : { ...item, saved: value };
  });
}

export const NO_CHECKLIST = "No checklist. Ask only for a detail the request cannot run without.";

/** What prepare_request tells the voice: what is known, then what to ask, required items first. */
export function prepareRequest(request: string, facts: readonly PersonaFact[]): string {
  const list = findChecklist(request);
  if (!list) return NO_CHECKLIST;
  const filled = fillChecklist(list, facts);
  const known = filled.filter((i) => i.saved !== undefined);
  const toAsk = filled.filter((i) => i.saved === undefined);
  const ordered = [...toAsk.filter((i) => i.kind === "required"), ...toAsk.filter((i) => i.kind === "preference")];
  const lines = [`Checklist: ${list.name}.`];
  if (known.length > 0) {
    lines.push(`Known from saved details (do not ask; put them in the goal): ${known.map((i) => `${i.key}: ${i.saved}`).join("; ")}.`);
  }
  lines.push("Ask in this order, one question per turn, skipping anything the caller already said:");
  ordered.forEach((i, n) => {
    const tags = [i.kind, ...(i.default ? [`default ${i.default}`] : []), ...(i.remember ? ["remember"] : [])];
    lines.push(`${n + 1}. ${i.key} (${tags.join(", ")}): ${i.question}`);
  });
  lines.push(
    'Ask every required item and at most two preference items; for the rest use the default and add it to the goal as "Assumed: ...". Call remember, with the item\'s key, only for items marked remember.',
  );
  return lines.join("\n");
}
