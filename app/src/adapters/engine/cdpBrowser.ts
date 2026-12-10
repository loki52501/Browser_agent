/** A short-lived connection to a browser's own DevTools endpoint (Target.* commands work there). */

const TIMEOUT_MS = 4_000;

export type CdpSend = (method: string, params?: object, sessionId?: string) => Promise<any>;

/** The browser-level DevTools WebSocket URL for a CDP value ("9222", "http://host:9222" or a ws:// URL). */
export async function browserWsUrl(cdp: string): Promise<string> {
  if (/^wss?:\/\//i.test(cdp)) return cdp;
  const base = /^\d+$/.test(cdp) ? `http://127.0.0.1:${cdp}` : cdp.replace(/\/+$/, "");
  const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = (await res.json()) as { webSocketDebuggerUrl?: string };
  if (!body.webSocketDebuggerUrl) throw new Error("no webSocketDebuggerUrl");
  return body.webSocketDebuggerUrl;
}

/** Opens the browser endpoint `wsUrl`, runs `fn`, and closes the connection. */
export async function withBrowserCdp<T>(wsUrl: string, fn: (send: CdpSend) => Promise<T>): Promise<T> {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map<number, (msg: { result?: any; error?: { message: string } }) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  };
  const send: CdpSend = (method, params = {}, sessionId) =>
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
    return await fn(send);
  } finally {
    ws.close();
  }
}

/** A page target as Target.getTargets gives it. */
export interface PageTarget {
  targetId: string;
  url: string;
  title: string;
  openerId?: string;
}

/** Every page (tab) of the browser at `wsUrl`, with the tab each was opened from. */
export async function pageTargets(wsUrl: string): Promise<PageTarget[]> {
  return withBrowserCdp(wsUrl, async (send) => {
    const { targetInfos } = (await send("Target.getTargets")) as {
      targetInfos: Array<PageTarget & { type: string }>;
    };
    return targetInfos
      .filter((t) => t.type === "page")
      .map((t) => ({ targetId: t.targetId, url: t.url, title: t.title, ...(t.openerId ? { openerId: t.openerId } : {}) }));
  });
}
