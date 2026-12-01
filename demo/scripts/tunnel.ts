import { spawn } from "node:child_process";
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
    fs.writeFileSync(tunnelUrlPath, `${lastWrittenUrl}\n`, "utf8");
    console.log(`Tunnel URL: ${lastWrittenUrl}`);
    console.log(`Saved to ${tunnelUrlPath}`);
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
    if (tail) {
      console.error(tail);
    }
    console.error(`cloudflared exited with code ${code}`);
    process.exitCode = code;
  }
});
