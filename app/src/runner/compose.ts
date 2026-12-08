/**
 * compose: writes text the owner wants posted in their name (a review, a comment, a message)
 * from their exact words, with every person, character and title name spelled as it really is.
 * Speech-to-text garbles names ("Surya Nasirya"), so the names are checked against a fact
 * sheet built from the current page and a web search, and every change is reported.
 *
 * Pipeline: facts (one extraction call; an entity is kept only when its name is in the source
 * it cites), draft (one call), check (deterministic name check, then one faithfulness call),
 * one redraft with the problems fed back, and the problems that remain.
 */
import type { LlmAdapter } from "../adapters/llm/Llm";
import type { WebSearchResponse } from "../adapters/web/parallel";
import type { ComposedText, NameCorrection, Step } from "../model/types";

export interface NamedEntity {
  name: string;
  /** e.g. "actor as Vikram", "director", "character". */
  role: string;
  /** The source the name was read from: a URL, or "page" for the current page. */
  source: string;
}

export interface FactSheet {
  subject: string;
  entities: NamedEntity[];
}

export interface ComposeResult {
  text: string;
  corrections: NameCorrection[];
  /** Why the text cannot be posted as is; empty when it can. */
  problems: string[];
}

export interface ComposeRequest {
  /** The owner's words, verbatim (a call transcript or a message). */
  ownerWords: string;
  /** What the text is for, e.g. "Letterboxd review of the film". */
  purpose: string;
  /** What the text is about, e.g. "Scene (2026 film)"; names are looked up for it. */
  subject: string;
  /** Language to write in; defaults to the language of the owner's words. */
  language?: string;
}

export interface ComposeDeps {
  llm: LlmAdapter;
  /** Model for the draft; the adapter's default (the planner) when unset. */
  draftModel?: string;
  /** Model for the extraction and faithfulness calls. */
  checkModel: string;
  /** The current page's text, or null when no page is open. */
  readPage: () => Promise<string | null>;
  /** Web search; null when web tools are off. */
  search: ((input: { objective: string; queries: string[] }) => Promise<WebSearchResponse>) | null;
}

export interface ComposeOutcome {
  facts: FactSheet;
  result: ComposeResult;
  /** Problems found in the first draft (empty when it passed). */
  firstProblems: string[];
}

/** A fill this long is owner text: act types it only when it is the text compose wrote. */
export const COMPOSE_MIN_FILL_CHARS = 120;

const APPROVAL_TEXT_MAX_CHARS = 1_500;
const PAGE_SOURCE_MAX_CHARS = 15_000;
const SEARCH_SOURCE_MAX_CHARS = 4_000;
const MAX_SEARCH_SOURCES = 6;
const MAX_ENTITIES = 40;

interface Source {
  id: string;
  /** Where a search source came from; the page has none. */
  url?: string;
  text: string;
}

const EXTRACT_SYSTEM = [
  "You list the real names connected with a subject (a film, show, book, place or event), read from the sources given.",
  "List cast members with the character each plays (role \"actor as CHARACTER\"), characters, directors, writers, composers and other crew, and the subject's own title.",
  "Copy every name exactly as the cited source writes it. `source` is the id of the source the name is written in, exactly as given in brackets.",
  "List only names written in the sources; never add a name from memory.",
  `List at most ${MAX_ENTITIES} names, the most prominent first (title, director, lead cast).`,
].join("\n");

const DRAFT_SYSTEM = [
  "You write text that the owner will post in their own name, from the owner's own words.",
  "Rules:",
  "1. Keep the owner's sentences, opinions and tone. You may fix punctuation and capitalization; change nothing else except names.",
  "2. Fix names only: correct the spelling of a person, character or title name, or map a garbled or partial name (speech-to-text often garbles them) to the closest real name in the fact sheet. When a name does not clearly match anyone, still use the closest real name.",
  "3. Add no opinion, praise, plot detail, fact or name that the owner did not say or refer to.",
  "4. Write in the requested language.",
  "5. In `corrections`, list every name you changed: `said` exactly as it is in the owner's words, `used` exactly as it is in your text.",
].join("\n");

const FAITHFUL_SYSTEM = [
  "You check that a text says only what its owner said.",
  "List each sentence of the text that states an opinion, praise, fact, plot detail or name the owner's words do not contain.",
  "Allowed and never listed: rewording for grammar, punctuation and capitalization, translation into another language, and the listed name corrections.",
].join("\n");

const ENTITIES_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    entities: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          role: { type: "string" },
          source: { type: "string" },
        },
        required: ["name", "role", "source"],
        additionalProperties: false,
      },
    },
  },
  required: ["entities"],
  additionalProperties: false,
};

const DRAFT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    text: { type: "string" },
    corrections: {
      type: "array",
      items: {
        type: "object",
        properties: { said: { type: "string" }, used: { type: "string" } },
        required: ["said", "used"],
        additionalProperties: false,
      },
    },
  },
  required: ["text", "corrections"],
  additionalProperties: false,
};

const FAITHFUL_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    unsupported: {
      type: "array",
      items: {
        type: "object",
        properties: { sentence: { type: "string" }, why: { type: "string" } },
        required: ["sentence", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["unsupported"],
  additionalProperties: false,
};

/** Runs facts, draft, check, and at most one redraft. */
export async function composeOwnerText(req: ComposeRequest, deps: ComposeDeps): Promise<ComposeOutcome> {
  const facts = await gatherFacts(req.subject, deps);
  const first = await draft(req, facts, deps, []);
  const firstProblems = await checkDraft(req, facts, first, deps);
  if (firstProblems.length === 0) return { facts, result: { ...first, problems: [] }, firstProblems };
  const second = await draft(req, facts, deps, firstProblems);
  return { facts, result: { ...second, problems: await checkDraft(req, facts, second, deps) }, firstProblems };
}

async function gatherFacts(subject: string, deps: ComposeDeps): Promise<FactSheet> {
  const sources: Source[] = [];
  const page = await deps.readPage();
  if (page && page.trim()) sources.push({ id: "page", text: page.slice(0, PAGE_SOURCE_MAX_CHARS) });
  if (deps.search) {
    try {
      const res = await deps.search({
        objective: `The real names connected with ${subject}: full cast and the characters they play, director, writers and crew.`,
        queries: [`${subject} cast characters`, `${subject} director crew`],
      });
      // Short ids, not URLs: the model repeats the id for every name it lists.
      res.results.slice(0, MAX_SEARCH_SOURCES).forEach((r, i) => {
        sources.push({ id: `s${i + 1}`, url: r.url, text: [r.title, ...r.excerpts].join("\n").slice(0, SEARCH_SOURCE_MAX_CHARS) });
      });
    } catch {
      // A failed search leaves the page as the only source; the draft then keeps unmatched names.
    }
  }
  if (sources.length === 0) return { subject, entities: [] };

  const res = await deps.llm.completeJson<{ entities: NamedEntity[] }>({
    purpose: "compose.entities",
    model: deps.checkModel,
    system: EXTRACT_SYSTEM,
    prompt: `Subject: ${subject}\n\n${sources.map((s) => `[${s.id}]\n${s.text}`).join("\n\n")}`,
    schemaName: "FactSheet",
    schema: ENTITIES_SCHEMA,
    effort: "low",
    maxTokens: 6_000,
  });
  return { subject, entities: groundedEntities(res.data.entities, sources) };
}

/** Keeps each entity whose name is written in the source it cites, once per name. */
function groundedEntities(entities: NamedEntity[], sources: Source[]): NamedEntity[] {
  const textById = new Map(sources.map((s) => [s.id, fold(s.text)]));
  const seen = new Set<string>();
  const kept: NamedEntity[] = [];
  for (const e of entities) {
    const name = fold(e.name);
    const sourceText = textById.get(e.source);
    if (!name || !sourceText?.includes(name) || seen.has(name)) continue;
    seen.add(name);
    const url = sources.find((s) => s.id === e.source)?.url;
    kept.push({ name: e.name.trim(), role: e.role.trim(), source: url ?? e.source });
  }
  return kept;
}

async function draft(
  req: ComposeRequest,
  facts: FactSheet,
  deps: ComposeDeps,
  problems: string[],
): Promise<{ text: string; corrections: NameCorrection[] }> {
  const factLines = facts.entities.map((e) => `- ${e.name} (${e.role})`);
  const prompt = [
    `Purpose: ${req.purpose}`,
    `Subject: ${facts.subject}`,
    `Language: ${req.language?.trim() || "the language of the owner's words"}`,
    "",
    "Owner's words (verbatim):",
    req.ownerWords,
    "",
    "Fact sheet (real names):",
    factLines.length > 0 ? factLines.join("\n") : "(none found: keep the owner's names as they are)",
    ...(problems.length > 0
      ? ["", "Your previous draft had these problems. Fix them:", ...problems.map((p) => `- ${p}`)]
      : []),
  ].join("\n");
  const res = await deps.llm.completeJson<{ text: string; corrections: NameCorrection[] }>({
    purpose: "compose.write",
    model: deps.draftModel,
    system: DRAFT_SYSTEM,
    prompt,
    schemaName: "ComposedText",
    schema: DRAFT_SCHEMA,
    effort: "medium",
    maxTokens: 2_000,
  });
  const corrections = res.data.corrections
    .map((c) => ({ said: c.said.trim(), used: c.used.trim() }))
    .filter((c) => c.said && c.used && fold(c.said) !== fold(c.used));
  return { text: res.data.text.trim(), corrections };
}

/** The deterministic name check; when it passes, the faithfulness call. */
async function checkDraft(
  req: ComposeRequest,
  facts: FactSheet,
  composed: { text: string; corrections: NameCorrection[] },
  deps: ComposeDeps,
): Promise<string[]> {
  const problems = nameProblems(req, facts, composed);
  if (problems.length > 0) return problems;
  const res = await deps.llm.completeJson<{ unsupported: Array<{ sentence: string; why: string }> }>({
    purpose: "compose.check",
    model: deps.checkModel,
    system: FAITHFUL_SYSTEM,
    prompt: [
      "Owner's words:",
      req.ownerWords,
      "",
      "Text:",
      composed.text,
      "",
      "Name corrections (said -> used):",
      composed.corrections.length > 0
        ? composed.corrections.map((c) => `- ${c.said} -> ${c.used}`).join("\n")
        : "(none)",
    ].join("\n"),
    schemaName: "Faithfulness",
    schema: FAITHFUL_SCHEMA,
    effort: "low",
    maxTokens: 800,
  });
  return res.data.unsupported.map((u) => `Not in the owner's words: "${u.sentence}" (${u.why})`);
}

/**
 * Every correction names a real entity and appears in the text. In Latin-script text, every
 * capitalized word (but the first word of a sentence) is in the owner's words or the subject,
 * or is a fact-sheet name listed as a correction.
 */
function nameProblems(
  req: ComposeRequest,
  facts: FactSheet,
  composed: { text: string; corrections: NameCorrection[] },
): string[] {
  const problems: string[] = [];
  const entityNames = facts.entities.map((e) => words(e.name));
  const text = fold(composed.text);
  for (const c of composed.corrections) {
    const used = words(c.used);
    if (!entityNames.some((name) => containsRun(name, used))) {
      problems.push(`Correction "${c.said}" -> "${c.used}": "${c.used}" is not a name in the fact sheet.`);
    } else if (!text.includes(fold(c.used))) {
      problems.push(`Correction "${c.said}" -> "${c.used}": "${c.used}" is not in the text.`);
    }
  }
  if (!isLatinText(composed.text)) return problems;

  const ownerWords = new Set([...words(req.ownerWords), ...words(facts.subject)]);
  const entityWords = new Set(entityNames.flat());
  const correctedWords = new Set(composed.corrections.flatMap((c) => words(c.used)));
  for (const run of capitalizedRuns(composed.text)) {
    for (const word of run.words) {
      const w = fold(word);
      if (ownerWords.has(w)) continue;
      if (!entityWords.has(w)) {
        problems.push(`"${run.text}" is not in the owner's words or the fact sheet: do not add names.`);
        break;
      }
      if (!correctedWords.has(w)) {
        problems.push(`"${run.text}" is not in the owner's words: list it as a correction, or leave it out.`);
        break;
      }
    }
  }
  return [...new Set(problems)];
}

interface CapitalizedRun {
  text: string;
  /** The run's multi-letter words to check: a sentence's first word is left out. */
  words: string[];
}

/** Runs of capitalized words separated by single spaces, e.g. "Surya Nasirya". */
function capitalizedRuns(text: string): CapitalizedRun[] {
  const runs: CapitalizedRun[] = [];
  const tokens = [...text.matchAll(/[\p{L}\p{M}][\p{L}\p{M}'’-]*/gu)];
  let current: { start: number; end: number; tokens: string[]; sentenceStart: boolean } | null = null;
  let prevEnd = 0;
  for (const m of tokens) {
    const word = m[0].replace(/['’]s$/u, "");
    const start = m.index;
    const gap = text.slice(prevEnd, start);
    const sentenceStart = prevEnd === 0 || /[.!?\n]/.test(gap);
    const capitalized = /^\p{Lu}/u.test(word);
    if (capitalized && current && /^ +$/.test(gap)) {
      current.tokens.push(word);
      current.end = start + m[0].length;
    } else {
      if (current) runs.push(toRun(text, current));
      current = capitalized ? { start, end: start + m[0].length, tokens: [word], sentenceStart } : null;
    }
    prevEnd = start + m[0].length;
  }
  if (current) runs.push(toRun(text, current));
  return runs.filter((r) => r.words.length > 0);
}

function toRun(
  text: string,
  run: { start: number; end: number; tokens: string[]; sentenceStart: boolean },
): CapitalizedRun {
  const checked = run.sentenceStart ? run.tokens.slice(1) : run.tokens;
  return { text: text.slice(run.start, run.end), words: checked.filter((w) => w.length >= 2) };
}

function isLatinText(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return letters > 0 && latin / letters >= 0.5;
}

/** Lowercase, accents stripped, spaces collapsed: for comparing names. */
function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function words(text: string): string[] {
  return (fold(text).match(/[\p{L}][\p{L}'’-]*/gu) ?? []).map((w) => w.replace(/['’]s$/u, ""));
}

/** True when `part` is a run of consecutive words of `whole` ("Nazriya" in "Nazriya Nazim"). */
function containsRun(whole: string[], part: string[]): boolean {
  if (part.length === 0) return false;
  for (let i = 0; i + part.length <= whole.length; i += 1) {
    if (part.every((w, j) => whole[i + j] === w)) return true;
  }
  return false;
}

/** The first fill of owner-length text that is not the composed text, or null. */
export function uncomposedLongFill(steps: Step[], composed: ComposedText | undefined): Step | null {
  for (const step of steps) {
    if (step.action !== "fill" || step.value.trim().length < COMPOSE_MIN_FILL_CHARS) continue;
    if (composed && step.value.trim() === composed.text.trim()) continue;
    return step;
  }
  return null;
}

/** The composed text and its name corrections, for the owner's approval message. */
export function composedApprovalNote(composed: ComposedText): string {
  const extra = composed.text.length - APPROVAL_TEXT_MAX_CHARS;
  const text = extra > 0 ? `${composed.text.slice(0, APPROVAL_TEXT_MAX_CHARS)}… (${extra} more characters)` : composed.text;
  const corrections =
    composed.corrections.length > 0
      ? ["Name corrections (you said -> used):", ...composed.corrections.map((c) => `- ${c.said} -> ${c.used}`)]
      : ["Name corrections: none"];
  return ["Text to be posted:", text, "", ...corrections].join("\n");
}
