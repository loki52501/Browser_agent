/**
 * Chrome tab groups for the agents' tabs in the shared browser (BROWSER_CDP). CDP has no tab-group
 * command, so this asks the agent-tab-groups extension (app/browser-ext/tab-groups, loaded by the
 * browser with --load-extension) to do it. Grouping is cosmetic: every failure is swallowed.
 */

const WORKER_FILE = "/agent-tab-groups.js";
const TIMEOUT_MS = 4_000;

/** Puts the tab `targetId` into the Chrome tab group titled `title`, creating it if needed. */
export type JoinTabGroup = (targetId: string, title: string) => Promise<void>;

let warned = false;

/** The browser-level DevTools WebSocket URL for a BROWSER_CDP value ("9222", "http://host:9222" or a ws:// URL). */
async function browserWsUrl(cdp: string): Promise<string> {
  if (/^wss?:\/\//i.test(cdp)) return cdp;
  const base = /^\d+$/.test(cdp) ? `http://127.0.0.1:${cdp}` : cdp.replace(/\/+$/, "");
  const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!body.webSocketDebuggerUrl) throw new Error("no webSocketDebuggerUrl");
  return body.webSocketDebuggerUrl;
}

async function groupOverCdp(cdp: string, targetId: string, title: string): Promise<string> {
  const ws = new WebSocket(await browserWsUrl(cdp));
  let nextId = 0;
  const pending = new Map<number, (msg: { result?: any; error?: { message: string } }) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  };
  const send = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("cannot connect"));
    });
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
  } finally {
    ws.close();
  }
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
