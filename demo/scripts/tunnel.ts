import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoDir = path.resolve(__dirname, "..");
const envPath = path.join(demoDir, ".env");
const tunnelUrlPath = path.join(demoDir, ".tunnel-url");

if (fs.existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

const config = loadConfig(process.env);
const targetUrl = `http://127.0.0.1:${config.vapiPort}`;
const provider = (process.env.TUNNEL_PROVIDER ?? "auto").trim().toLowerCase();

function saveTunnelUrl(url: string) {
  const clean = url.trim().replace(/\/+$/, "");
  fs.writeFileSync(tunnelUrlPath, `${clean}\n`, "utf8");
  console.log(`Tunnel URL: ${clean}`);
  console.log(`Saved to ${tunnelUrlPath}`);
}

function getTailscaleDnsName(): string | null {
  try {
    const raw = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const parsed = JSON.parse(raw) as { Self?: { DNSName?: string } };
    const dns = parsed.Self?.DNSName?.replace(/\.+$/, "");
    return dns ? `https://${dns}` : null;
  } catch {
    return null;
  }
}

function startTailscaleFunnel(): Promise<boolean> {
  const expectedUrl = getTailscaleDnsName();
  console.log(`Starting Tailscale Funnel to ${targetUrl}...`);

  return new Promise((resolve) => {
    const child = spawn("tailscale", ["funnel", String(config.vapiPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let buffer = "";
    let announced = false;
    let settled = false;

    const urlPattern = /https:\/\/[a-z0-9.-]+\.ts\.net/i;

    function inspect(chunk: Buffer | string) {
      const text = chunk.toString("utf8");
      buffer = (buffer + text).slice(-4096);
      const match = buffer.match(urlPattern);
      const found = match?.[0] ?? (buffer.includes("Available on the internet") ? expectedUrl : null);
      if (found && !announced) {
        announced = true;
        saveTunnelUrl(found);
        if (!settled) {
          settled = true;
          resolve(true);
        }
      }
    }

    child.stdout.on("data", inspect);
    child.stderr.on("data", inspect);

    child.on("error", () => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    });

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      child.kill();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    child.on("exit", (code) => {
      if (!announced) {
        const tail = buffer.trim();
        if (tail) console.error(tail);
        if (!settled) {
          settled = true;
          resolve(false);
        }
      } else if (!shuttingDown && code && code !== 0) {
        console.error(`tailscale funnel exited with code ${code}`);
        process.exitCode = code;
      }
    });
  });
}

function startCloudflared(): void {
  const urlPattern = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
  console.log(`Starting cloudflared tunnel to ${targetUrl}...`);

  const child = spawn("cloudflared", ["tunnel", "--url", targetUrl], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let lastWrittenUrl: string | undefined;
  let buffer = "";

  function inspectChunk(chunk: Buffer | string) {
    const text = chunk.toString("utf8");
    buffer = (buffer + text).slice(-4096);
    const match = buffer.match(urlPattern);
    if (match && match[0] !== lastWrittenUrl) {
      lastWrittenUrl = match[0];
      saveTunnelUrl(lastWrittenUrl);
    }
  }

  child.stdout.on("data", inspectChunk);
  child.stderr.on("data", inspectChunk);

  child.on("error", (err) => {
    console.error(`Failed to start cloudflared: ${err.message}`);
    process.exitCode = 1;
  });

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    child.kill();
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  child.on("exit", (code) => {
    if (!shuttingDown && code && code !== 0) {
      const tail = buffer.trim();
      if (tail) console.error(tail);
      console.error(`cloudflared exited with code ${code}`);
      process.exitCode = code;
    }
  });
}

async function main() {
  if (provider === "cloudflared") {
    startCloudflared();
    return;
  }

  const tsOk = await startTailscaleFunnel();
  if (tsOk) return;

  if (provider === "tailscale") {
    console.error("Tailscale Funnel did not start.");
    process.exitCode = 1;
    return;
  }

  console.log("Falling back to cloudflared quick tunnel...");
  startCloudflared();
}

void main();
