/**
 * What the voice assistant knows about the caller (the user whose verified number is calling):
 * stated facts (name, home area, preferences), what the browser is doing now, and their recent
 * requests with their results. The assistant reads it with `get_context` at the start of every call and
 * saves new lasting details with `remember`, so calls are stateful across the conversation.
 * `prepare_request` checks a request's checklist against the same saved details.
 */
import type { EpisodeRecord, PersonaFact } from "../model/types";
import { prepareRequest } from "./voice/intake";

export interface PhoneContextSources {
  listFacts(): Promise<PersonaFact[]>;
  setFact(key: string, value: string): Promise<void>;
  recentEpisodes(limit: number): Promise<EpisodeRecord[]>;
  /** One line about the browser right now, e.g. "running: Compare seats…" or "idle". */
  currentActivity(): Promise<string>;
}

export interface PhoneContext {
  describe(): Promise<string>;
  remember(key: string, value: string): Promise<string>;
  /** What to ask before a request, with the items the caller's saved details already answer. */
  prepare(request: string): Promise<string>;
}

const MAX_KEY = 40;
const MAX_VALUE = 200;

/** Normalises a spoken detail name ("Home Zip code") to a stable key ("home_zip_code"). */
export function normaliseFactKey(key: string): string {
  return key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_KEY);
}

/** The spoken-context text: short, plain, newest first. */
export function formatPhoneContext(
  facts: readonly PersonaFact[],
  activity: string,
  episodes: readonly EpisodeRecord[],
  now: Date = new Date(),
): string {
  const lines: string[] = [];
  if (facts.length > 0) {
    lines.push("Owner details:");
    for (const f of [...facts].sort((a, b) => a.key.localeCompare(b.key))) lines.push(`- ${f.key}: ${f.value}`);
  } else {
    lines.push("Owner details: none saved yet (ask for what a request needs, then call remember).");
  }
  lines.push(`Browser now: ${activity}`);
  const recent = episodes.filter((e) => e.kind === "task").slice(0, 3);
  if (recent.length > 0) {
    lines.push("Recent requests (newest first):");
    for (const e of recent) {
      lines.push(`- ${ago(e.createdAt, now)}, ${e.status}: ${clip(e.goal ?? "", 120)}. Result: ${clip(e.summary, 260)}`);
    }
  }
  return lines.join("\n");
}

export class PhoneContextService implements PhoneContext {
  constructor(private readonly sources: PhoneContextSources) {}

  async describe(): Promise<string> {
    const [facts, activity, episodes] = await Promise.all([
      this.sources.listFacts(),
      this.sources.currentActivity(),
      this.sources.recentEpisodes(6),
    ]);
    return formatPhoneContext(facts, activity, episodes);
  }

  async prepare(request: string): Promise<string> {
    return prepareRequest(request, await this.sources.listFacts());
  }

  async remember(key: string, value: string): Promise<string> {
    const k = normaliseFactKey(key);
    const v = value.replace(/\s+/g, " ").trim().slice(0, MAX_VALUE);
    if (!k || !v) return "Tell me what to remember.";
    try {
      await this.sources.setFact(k, v);
      return `Saved ${k}.`;
    } catch (err) {
      // The persona store refuses secrets (card numbers, passwords, codes).
      return `Not saved: ${err instanceof Error ? err.message : "invalid detail"}.`;
    }
  }
}

function ago(iso: string, now: Date): string {
  const ms = now.getTime() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "recently";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(1, min)} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function clip(text: string, max: number): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
