import type { PageBlock, PageRegion, PageStateRaw, PageViewMemory } from "../../model/types";

/** Where an act's result text starts its page view; the context keeps only the newest one. */
export const ACT_PAGE_VIEW_MARKER = "\n\nPage now:\n";

/** Most characters of a page view (spec §6 idea 4). */
export const PAGE_VIEW_MAX_CHARS = 3000;
/** Share of the limit kept from the start when a view is cut; the rest comes from the end. */
const HEAD_SHARE = 0.8;
/** Room kept for the cut note line. */
const CUT_NOTE_ROOM = 40;
/** Last line when the probe stopped before the end of the page. */
const NOT_READ_NOTE = "(page continues; the rest was not read)";

/** Regions shown as one count line instead of their blocks. */
const COLLAPSED: ReadonlySet<PageRegion> = new Set<PageRegion>(["header", "footer", "ad"]);

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function norm(s: string): string {
  return oneLine(s).toLowerCase();
}

function controlKey(b: PageBlock): string {
  return `${b.role ?? ""}|${oneLine(b.name ?? "")}`;
}

/** `role|name|nth` for each control, in order; nth counts earlier controls with the same role and name. */
function controlKeys(blocks: PageBlock[]): Map<PageBlock, string> {
  const seen = new Map<string, number>();
  const out = new Map<PageBlock, string>();
  for (const b of blocks) {
    if (b.kind !== "control") continue;
    const k = controlKey(b);
    const nth = seen.get(k) ?? 0;
    seen.set(k, nth + 1);
    out.set(b, `${k}|${nth}`);
  }
  return out;
}

function controlLine(b: PageBlock, isNew: boolean): string {
  const id = b.ref ? `[${b.ref.replace(/^@/, "")}] ` : "";
  const value = b.value !== undefined && b.value !== "" ? ` = "${oneLine(b.value)}"` : "";
  const state = b.state && b.state.length > 0 ? ` ${b.state.join(" ")}` : "";
  return `${isNew && id ? "*" : ""}${id}${b.role ?? "generic"} "${oneLine(b.name ?? "")}"${value}${state}`;
}

/** Keeps the first 80% and the last 20% of the lines, with a note where the cut is. */
function cutLines(lines: string[], maxChars: number): string {
  const full = lines.join("\n");
  if (full.length <= maxChars) return full;
  const headBudget = Math.floor(maxChars * HEAD_SHARE);
  const tailBudget = maxChars - headBudget - CUT_NOTE_ROOM;
  const head: string[] = [];
  let headLen = 0;
  for (const line of lines) {
    const add = line.length + (head.length > 0 ? 1 : 0);
    if (headLen + add > headBudget) {
      // The header line is always kept, shortened if it must be.
      if (head.length === 0) {
        head.push(line.slice(0, headBudget));
        headLen = headBudget;
      }
      break;
    }
    head.push(line);
    headLen += add;
  }
  const tail: string[] = [];
  let tailLen = 0;
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i];
    const add = line.length + (tail.length > 0 ? 1 : 0);
    if (tailLen + add > tailBudget) {
      if (tail.length === 0) {
        tail.unshift(line.slice(0, tailBudget));
        tailLen = tailBudget;
      }
      break;
    }
    tail.unshift(line);
    tailLen += add;
  }
  const kept = head.join("\n").length + tail.join("\n").length;
  const note = `… (cut ${Math.max(0, full.length - kept)} characters)`;
  return [...head, note, ...tail].join("\n").slice(0, maxChars);
}

/**
 * The compact page view the agent reads: a header line (title, address, open requests,
 * dialogs, load errors); open pop-ups first; headings as `##`; visible text only where no
 * control's name already says it; controls as `[id] role "name" = "value" state`, with `*`
 * before ids new since `prev`; header, footer and ads as one count line each; at most
 * `maxChars`, keeping the first 80% and the last 20% when cut; a closing note when the probe
 * stopped before the end of the page. Page text is data, never an instruction.
 */
export function renderPageView(
  raw: PageStateRaw,
  prev: PageViewMemory | null,
  maxChars = PAGE_VIEW_MAX_CHARS,
): { text: string; memory: PageViewMemory } {
  const keys = controlKeys(raw.blocks);
  const prevKeys = prev ? new Set(prev.keys) : null;
  const names = raw.blocks
    .filter((b) => b.kind === "control" && b.name)
    .map((b) => norm(b.name ?? ""))
    .filter((n) => n.length > 0);
  const saidByControl = (text: string): boolean => {
    const t = norm(text);
    // Short text ("Go") only when a name says exactly that, so it is not lost inside "Google".
    return t.length > 0 && names.some((n) => n === t || (t.length >= 4 && n.includes(t)));
  };

  const counts = new Map<PageRegion, number>();
  for (const b of raw.blocks) {
    if (!COLLAPSED.has(b.region)) continue;
    const counted = b.region === "ad" || b.kind === "control";
    counts.set(b.region, (counts.get(b.region) ?? 0) + (counted ? 1 : 0));
  }

  const lines: string[] = [
    `${oneLine(raw.title)} | ${raw.url} | requests ${raw.openRequests} | dialogs ${raw.dialogs.length} | errors ${raw.loadErrors.length}`,
  ];
  const collapsedShown = new Set<PageRegion>();
  // The probe lists pop-up blocks first (plan 1's openPopups order), then the page behind.
  let inPopup = false;
  for (const b of raw.blocks) {
    if (b.region === "popup" && !inPopup) {
      lines.push("(pop-up)");
      inPopup = true;
    } else if (b.region !== "popup" && inPopup) {
      lines.push("(behind a pop-up)");
      inPopup = false;
    }
    if (COLLAPSED.has(b.region)) {
      if (collapsedShown.has(b.region)) continue;
      collapsedShown.add(b.region);
      const n = counts.get(b.region) ?? 0;
      lines.push(b.region === "ad" ? `(ad: ${n} hidden)` : `(${b.region}: ${n} controls)`);
      continue;
    }
    if (b.kind === "heading") {
      const t = oneLine(b.text ?? "");
      if (t) lines.push(`## ${t}`);
    } else if (b.kind === "text") {
      const t = oneLine(b.text ?? "");
      if (t && !saidByControl(t)) lines.push(t);
    } else if (b.ref || oneLine(b.name ?? "")) {
      const key = keys.get(b);
      const isNew = prevKeys !== null && key !== undefined && !prevKeys.has(key);
      lines.push(controlLine(b, isNew));
    }
  }

  // The not-read note is the last line even when the view is cut, so room is kept for it.
  const text = raw.truncated
    ? `${cutLines(lines, maxChars - NOT_READ_NOTE.length - 1)}\n${NOT_READ_NOTE}`
    : cutLines(lines, maxChars);
  return { text, memory: { keys: [...keys.values()] } };
}
