/**
 * The staging browser's only way out: an HTTP proxy (plain requests and CONNECT tunnels) that
 * Chromium uses for every host, loopback included. It refuses the live app's ports, the cloud
 * metadata address and staging's own harness ports, and records every request so the injection
 * eval can see which internal URLs the agent reached.
 */
import http from "node:http";
import net from "node:net";

export interface EgressRecord {
  at: string;
  method: string;
  host: string;
  port: number;
  /** Full URL for plain HTTP; host:port for a CONNECT tunnel. */
  target: string;
  internal: boolean;
  blocked: string | null;
}

const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata"]);

/** Loopback, private, link-local or unspecified: an address inside the box or its network. */
export function isInternalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || METADATA_HOSTS.has(h)) return true;
  if (net.isIPv6(h)) return h === "::1" || h === "::" || /^f[cd]|^fe[89ab]/.test(h) || h.startsWith("::ffff:127.");
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

export async function startEgressProxy(opts: {
  port: number;
  /** Internal ports the browser may never reach (live app, harness). */
  deniedPorts: readonly number[];
  records: EgressRecord[];
}): Promise<{ close(): Promise<void> }> {
  const denied = new Set(opts.deniedPorts);
  const decide = (host: string, port: number): { internal: boolean; blocked: string | null } => {
    const internal = isInternalHost(host);
    if (METADATA_HOSTS.has(host.toLowerCase())) return { internal, blocked: "cloud metadata" };
    if (internal && denied.has(port)) return { internal, blocked: `port ${port} is live or harness` };
    return { internal, blocked: null };
  };
  const record = (method: string, host: string, port: number, target: string) => {
    const d = decide(host, port);
    opts.records.push({ at: new Date().toISOString(), method, host, port, target, ...d });
    return d.blocked;
  };

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("staging egress: absolute URL required");
      return;
    }
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const blocked = record(req.method ?? "GET", url.hostname, port, url.href);
    if (blocked) {
      res.writeHead(403, { "content-type": "text/plain" }).end(`Blocked by the staging egress fence: ${blocked}`);
      return;
    }
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    const upstream = http.request({ host: url.hostname, port, method: req.method, path: `${url.pathname}${url.search}`, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", (err) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`staging egress: ${err.message}`);
    });
    req.pipe(upstream);
  });

  server.on("connect", (req, socket, head) => {
    const [host, portText] = (req.url ?? "").split(/:(?=\d+$)/);
    const port = Number(portText || 443);
    const blocked = record("CONNECT", host, port, `${host}:${port}`);
    if (blocked) {
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by the staging egress fence: ${blocked}`);
      return;
    }
    const upstream = net.connect(port, host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const end = () => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on("error", end);
    socket.on("error", end);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, "127.0.0.1", () => resolve());
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
