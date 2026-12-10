import type { LoadingSign, ProgressSnapshot } from "../../model/types";

export type { ProgressSnapshot };

const signKey = (signs: readonly LoadingSign[]): string =>
  signs
    .map((s) => `${s.kind}|${s.detail}`)
    .sort()
    .join("\n");

/** The page moved on between two snapshots: a new address, other loading signs, or other text. */
export function progressed(a: ProgressSnapshot, b: ProgressSnapshot): boolean {
  return a.url !== b.url || signKey(a.signs) !== signKey(b.signs) || a.textLength !== b.textLength || a.textHash !== b.textHash;
}

export const signsText = (signs: readonly LoadingSign[]): string[] => signs.map((s) => s.detail || s.kind);

/** The line an observe adds while the page is loading; null when it is not. */
export function loadingLine(signs: readonly LoadingSign[]): string | null {
  return signs.length > 0 ? `Page still loading: ${signsText(signs).join(", ")}` : null;
}

/** Longest one waitFor may wait. */
export const WAIT_FOR_MAX_MS = 30_000;
/** How often waitFor looks at the page. */
export const WAIT_FOR_POLL_MS = 500;

export interface WaitForArgs {
  text?: string;
  gone?: string;
  upToMs?: number;
}

export interface WaitForResult {
  ready: boolean;
  waitedMs: number;
  /** Time the page showed loading signs or open requests: the script's clock stops for it. */
  pausedMs: number;
  stillLoading: string[];
  /** The page changed while waiting. */
  progressed: boolean;
}

export interface WaitForDeps {
  progress: (find: string[]) => Promise<ProgressSnapshot>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** The waitFor arguments as given, or why they cannot be used. */
export function parseWaitForArgs(raw: Record<string, unknown>): { text?: string; gone?: string; upToMs: number } | string {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const text = str(raw.text);
  const gone = str(raw.gone);
  if (!text && !gone) return "waitFor needs text (to appear) or gone (to disappear)";
  const asked = typeof raw.upToMs === "number" && Number.isFinite(raw.upToMs) ? raw.upToMs : WAIT_FOR_MAX_MS;
  return { ...(text ? { text } : {}), ...(gone ? { gone } : {}), upToMs: Math.min(Math.max(asked, 0), WAIT_FOR_MAX_MS) };
}

/**
 * Waits until `text` is on the page and `gone` is not, or `upToMs` (at most 30 s) passes.
 * A page probe that fails counts as nothing found and nothing loading.
 */
export async function waitForPage(deps: WaitForDeps, args: { text?: string; gone?: string; upToMs: number }): Promise<WaitForResult> {
  const find = [args.text, args.gone].filter((t): t is string => t !== undefined);
  const start = deps.now();
  let first: ProgressSnapshot | null = null;
  let last: ProgressSnapshot | null = null;
  let pausedMs = 0;
  for (;;) {
    let snap: ProgressSnapshot | null;
    try {
      snap = await deps.progress(find);
    } catch {
      snap = null;
    }
    first ??= snap;
    if (snap) last = snap;
    const found = snap?.found ?? [];
    const hasText = args.text === undefined || found[0] === true;
    const isGone = args.gone === undefined || found[args.text === undefined ? 0 : 1] === false;
    const waitedMs = deps.now() - start;
    const ready = snap !== null && hasText && isGone;
    if (ready || waitedMs >= args.upToMs) {
      return {
        ready,
        waitedMs,
        pausedMs,
        stillLoading: signsText(last?.signs ?? []),
        progressed: first !== null && last !== null && progressed(first, last),
      };
    }
    const nap = Math.min(WAIT_FOR_POLL_MS, args.upToMs - waitedMs);
    await deps.sleep(nap);
    if (snap && (snap.signs.length > 0 || snap.inflight > 0)) pausedMs += nap;
  }
}

/** waitFor's result line: what it waited for, whether it came, and whether the page is still busy. */
export function formatWaitFor(args: { text?: string; gone?: string }, res: WaitForResult): string {
  const what = [args.text ? `"${args.text}" to show` : "", args.gone ? `"${args.gone}" to go` : ""].filter(Boolean).join(" and ");
  const s = (res.waitedMs / 1000).toFixed(1);
  if (res.ready) return `ready: waited ${s} s for ${what}.`;
  const loading = res.stillLoading.length > 0 ? ` Page still loading: ${res.stillLoading.join(", ")}.` : "";
  const change = res.progressed ? " The page is still changing: wait again." : " The page did not change.";
  return `not ready: waited ${s} s for ${what}.${loading}${change}`;
}

/** A helper's lease: renewed to this whenever a turn shows progress. */
export const HELPER_LEASE_MS = 60_000;
/** Under this much lease (or ceiling) left, the next turn must report. */
export const HELPER_LAST_TURN_MS = 25_000;

/** Where a helper stands on time: stop now (and why), or go on, with the next turn its last. */
export function helperClock(
  now: number,
  t: { startedAt: number; renewedAt: number; ceilingMs: number }
): { stop: "stalled" | "ceiling" | null; lastTurn: boolean } {
  const leaseLeft = HELPER_LEASE_MS - (now - t.renewedAt);
  const ceilingLeft = t.ceilingMs - (now - t.startedAt);
  if (ceilingLeft <= 0) return { stop: "ceiling", lastTurn: false };
  if (leaseLeft <= 0) return { stop: "stalled", lastTurn: false };
  return { stop: null, lastTurn: leaseLeft < HELPER_LAST_TURN_MS || ceilingLeft < HELPER_LAST_TURN_MS };
}
