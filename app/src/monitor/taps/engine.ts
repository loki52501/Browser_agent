/**
 * The browser's tap: each Engine command becomes an `engine` span with the site it worked on,
 * what it was asked to do and what came of it (`action` and `result` in the span's attrs).
 * Text typed into a page is recorded as a length, never as the text. Commands under 25 ms are
 * counted, not stored; commands outside any trace (the panel's live picture) are counted only.
 * The engine is wrapped from outside, so adapters/ never sees this.
 */
import type { Engine } from "../../adapters/engine/Engine";
import type { ProgressSnapshot, SettleResult, Snapshot, Step, StepOutcome, TypeTextResult } from "../../model/types";
import type { Attrs, Telemetry } from "../Telemetry";

/** Every Engine command (all return promises). */
const COMMANDS = [
  "start",
  "stop",
  "open",
  "snapshot",
  "act",
  "url",
  "screenshot",
  "screenshotBuffer",
  "viewport",
  "mouseClick",
  "mouseWheel",
  "insertText",
  "pressKey",
  "reload",
  "goBack",
  "describeTarget",
  "pageFacts",
  "probeTarget",
  "probePage",
  "probeView",
  "probePoint",
  "pageState",
  "settle",
  "loadingSigns",
  "progress",
  "checkClickable",
  "typeText",
  "setValueDirect",
  "inputKind",
  "dialog",
  "dialogStatus",
  "ownTabs",
  "releaseTabs",
] as const satisfies ReadonlyArray<keyof Engine>;

const COMMAND_SET: ReadonlySet<string> = new Set(COMMANDS);

export function siteOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

const MAX_STEPS = 20;

function short(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The address without its query and fragment, where link tokens and search terms sit. */
function pageAddress(url: string): string {
  try {
    const u = new URL(url);
    return short(`${u.origin}${u.pathname}`);
  } catch {
    return short(url.split(/[?#]/)[0] ?? "");
  }
}

/** A step as asked, with what would be typed replaced by its length. */
export function describeStep(step: Step): Attrs {
  const out: Attrs = { action: step.action };
  for (const [key, value] of Object.entries(step)) {
    if (key === "action" || key === "expect" || value === undefined) continue;
    if (key === "value" || key === "text" || key === "params") out[`${key}Chars`] = typeof value === "string" ? value.length : JSON.stringify(value).length;
    else if (key === "url" && typeof value === "string") out.url = pageAddress(value);
    else if (typeof value === "string") out[key] = short(value);
    else out[key] = value;
  }
  return out;
}

function describeOutcome(o: StepOutcome): Attrs {
  return {
    ok: o.ok,
    ms: o.ms,
    ...(o.status ? { status: o.status } : {}),
    ...(o.changed !== undefined ? { changed: o.changed } : {}),
    ...(o.error ? { error: short(o.error) } : {}),
    ...(o.detail ? { detail: short(o.detail) } : {}),
    ...(o.settle ? { settle: { ms: o.settle.ms, endedBy: o.settle.endedBy, extendedMs: o.settle.extendedMs, stillLoading: o.settle.stillLoading.length } } : {}),
    ...(o.dialog ? { dialog: true } : {}),
    ...(o.newTabs?.length ? { newTabs: o.newTabs.length } : {}),
  };
}

/** What a command was asked to do, from its arguments. */
export function describeAction(command: string, args: unknown[]): Attrs | null {
  const [a, b] = args;
  switch (command) {
    case "open":
      return typeof a === "string" ? { url: pageAddress(a) } : null;
    case "act":
      return Array.isArray(a) ? { count: a.length, steps: (a as Step[]).slice(0, MAX_STEPS).map(describeStep) } : null;
    case "mouseClick":
      return { x: a, y: b };
    case "mouseWheel":
      return { deltaY: a };
    case "pressKey":
      return { key: a };
    case "insertText":
      return { chars: typeof a === "string" ? a.length : 0 };
    case "typeText":
    case "setValueDirect":
      return { ...(a && typeof a === "object" ? { step: describeStep(a as Step) } : {}), chars: typeof b === "string" ? b.length : 0 };
    case "describeTarget":
    case "probeTarget":
    case "checkClickable":
    case "inputKind":
      return a && typeof a === "object" ? { step: describeStep(a as Step) } : null;
    case "probePoint":
      return a && typeof a === "object" ? { ...(a as { x: number; y: number }), describe: typeof b === "string" ? short(b) : null } : null;
    case "dialog":
      return a && typeof a === "object" ? { accept: (a as { accept: boolean }).accept } : null;
    case "snapshot": {
      const o = (a ?? {}) as { screenshot?: string; includeScreenshot?: boolean; query?: string };
      return { screenshot: o.screenshot ?? (o.includeScreenshot ? "always" : "never"), ...(o.query ? { queryChars: o.query.length } : {}) };
    }
    case "settle":
      return a && typeof a === "object" ? { ...(a as object) } : null;
    default:
      return null;
  }
}

/** What came of a command, small: counts, states and addresses, never page text. */
export function describeResult(command: string, out: unknown): Attrs | null {
  if (out === null || out === undefined) return null;
  switch (command) {
    case "act":
      return Array.isArray(out) ? { failed: (out as StepOutcome[]).filter((o) => !o.ok).length, outcomes: (out as StepOutcome[]).slice(0, MAX_STEPS).map(describeOutcome) } : null;
    case "snapshot": {
      const s = out as Snapshot;
      return {
        url: pageAddress(s.url ?? ""),
        elements: s.elements?.length ?? 0,
        textChars: s.pageText?.length ?? 0,
        popups: s.popups?.length ?? 0,
        screenshot: Boolean(s.screenshotPath || s.screenshotBase64),
        ...(s.screenshotPath ? { screenshotPath: s.screenshotPath } : {}),
        ...(s.screenshotReasons?.length ? { screenshotReasons: s.screenshotReasons } : {}),
        ...(s.hasSensitiveValue ? { sensitive: true } : {}),
      };
    }
    case "url":
      return typeof out === "string" ? { url: pageAddress(out) } : null;
    case "settle": {
      const r = out as SettleResult;
      return typeof r === "object" ? { ...r } : null;
    }
    case "progress": {
      const p = out as ProgressSnapshot;
      return { url: pageAddress(p.url ?? ""), signs: p.signs?.length ?? 0, inflight: p.inflight, textLength: p.textLength, textHash: p.textHash, ...(p.found ? { found: p.found } : {}) };
    }
    case "loadingSigns":
      return Array.isArray(out) ? { signs: out.length } : null;
    case "checkClickable":
      return typeof out === "object" ? { ...(out as object) } : null;
    case "typeText": {
      const t = out as TypeTextResult;
      return typeof t === "object" ? Object.fromEntries(Object.entries(t).filter(([, v]) => typeof v !== "string")) : null;
    }
    case "setValueDirect":
    case "inputKind":
      return { value: out };
    case "dialogStatus":
      return { open: (out as { open: boolean }).open };
    case "ownTabs":
      return Array.isArray(out) ? { tabs: out.length } : null;
    case "probeTarget":
    case "probePage":
    case "probeView":
    case "probePoint":
    case "pageState": {
      const r = out as { value: unknown; reason?: string };
      return { answered: r.value !== null && r.value !== undefined, ...(r.reason ? { reason: r.reason } : {}) };
    }
    default:
      return null;
  }
}

/** Describing a command never fails it. */
function safely(describe: () => Attrs | null): Attrs | null {
  try {
    return describe();
  } catch {
    return null;
  }
}

export function traceEngine<E extends Engine>(engine: E, telemetry: Telemetry, opts: { minMs?: number } = {}): E {
  const minMs = opts.minMs ?? 25;
  let lastUrl: string | null = null;
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (typeof prop !== "string" || !COMMAND_SET.has(prop)) return (value as (...a: unknown[]) => unknown).bind(target);
      return (...args: unknown[]) => {
        const url = prop === "open" && typeof args[0] === "string" ? args[0] : lastUrl;
        const action = safely(() => describeAction(prop, args));
        return telemetry.span({ kind: "engine", name: prop, site: siteOf(url), minMs, inTraceOnly: true, attrs: action ? { action } : {} }, async (span) => {
          const out: unknown = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          const result = safely(() => describeResult(prop, out));
          if (result) span.set({ result });
          if (prop === "open" && typeof args[0] === "string") lastUrl = args[0];
          else if (prop === "url" && typeof out === "string") lastUrl = out;
          else if (prop === "snapshot" && out && typeof (out as Snapshot).url === "string") lastUrl = (out as Snapshot).url;
          else if (prop === "act" && Array.isArray(out)) {
            for (const r of (out as StepOutcome[]).flatMap((o) => o.newTabs ?? [])) {
              telemetry.event("new_tab", {
                decision: r.decision,
                reason: r.reason,
                site: siteOf(r.tab.url),
                ...(r.detail ? { detail: r.detail } : {}),
              });
            }
          }
          return out;
        });
      };
    },
  });
}
