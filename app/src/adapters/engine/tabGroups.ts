/**
 * Chrome tab groups for the agents' tabs in the shared browser (BROWSER_CDP). CDP has no tab-group
 * command, so this asks the agent-tab-groups extension (app/browser-ext/tab-groups, loaded by the
 * browser with --load-extension) to do it. Grouping is cosmetic: every failure is swallowed.
 */

import { browserWsUrl, withBrowserCdp } from "./cdpBrowser";

const WORKER_FILE = "/agent-tab-groups.js";
const TIMEOUT_MS = 4_000;

/** Puts the tab `targetId` into the Chrome tab group titled `title`, creating it if needed. */
export type JoinTabGroup = (targetId: string, title: string) => Promise<void>;

let warned = false;

async function groupOverCdp(cdp: string, targetId: string, title: string): Promise<string> {
  return withBrowserCdp(await browserWsUrl(cdp), async (send) => {
    // The worker wakes on the agent's new tab; give it a moment to show up.
    let worker: { targetId: string } | undefined;
    for (let i = 0; i < 10 && !worker; i++) {
      const { targetInfos } = await send("Target.getTargets");
      worker = targetInfos.find((t: { type: string; url: string }) => t.type === "service_worker" && t.url.endsWith(WORKER_FILE));
      if (!worker) await new Promise((r) => setTimeout(r, 200));
    }
    if (!worker) throw new Error("the agent-tab-groups extension is not loaded in the browser");
    const { sessionId } = await send("Target.attachToTarget", { targetId: worker.targetId, flatten: true });
    const out = await send(
      "Runtime.evaluate",
      { expression: `groupTab(${JSON.stringify(targetId)}, ${JSON.stringify(title)})`, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text);
    return String(out.result?.value);
  });
}

/** The JoinTabGroup for the browser at `cdp`. Never throws; warns once when grouping is unavailable. */
export function cdpTabGroups(cdp: string): JoinTabGroup {
  return async (targetId, title) => {
    try {
      await Promise.race([
        groupOverCdp(cdp, targetId, title),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), TIMEOUT_MS * 2).unref()),
      ]);
    } catch (err) {
      if (warned) return;
      warned = true;
      console.warn(`[tab groups] not grouping tabs: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}
