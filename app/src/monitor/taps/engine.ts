/**
 * The browser's tap: each Engine command becomes an `engine` span with the site it worked on.
 * Commands under 25 ms are counted, not stored; commands outside any trace (the panel's live
 * picture) are counted only. The engine is wrapped from outside, so adapters/ never sees this.
 */
import type { Engine } from "../../adapters/engine/Engine";
import type { Snapshot, StepOutcome } from "../../model/types";
import type { Telemetry } from "../Telemetry";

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
        return telemetry.span({ kind: "engine", name: prop, site: siteOf(url), minMs, inTraceOnly: true }, async () => {
          const out: unknown = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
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
