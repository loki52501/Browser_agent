import fs from "node:fs";
import path from "node:path";

function readTunnelUrl(appRoot: string): string | undefined {
  const tunnelPath = path.join(appRoot, ".tunnel-url");
  if (!fs.existsSync(tunnelPath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(tunnelPath, "utf8").trim().replace(/\/+$/, "");
    return raw.startsWith("https://") ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The base of every link sent out (approval, portal, invite, email confirm): PORTAL_BASE_URL,
 * else app/.tunnel-url, else the local panel port.
 */
export function publicBaseUrl(input: { portalBaseUrl?: string; panelPort: number }, appRoot: string): string {
  return (input.portalBaseUrl ?? readTunnelUrl(appRoot) ?? `http://127.0.0.1:${input.panelPort}`).replace(/\/+$/, "");
}
