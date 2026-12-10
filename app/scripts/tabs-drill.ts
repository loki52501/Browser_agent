/**
 * New-tab drill: real clicks that open tabs, in a real headless Chromium, never the shared one.
 *
 *   npm run tabs:drill
 *
 * Serves a local page with a target=_blank link, a noopener link, a window.open sign-in pop-up
 * that closes itself, an about:blank tab, a same-page tab, an ad tab, a refused tab and a click
 * that opens a tab and moves its own page. Each case runs in two modes:
 *   own     agent-browser launches its own headless Chromium (members, helpers without CDP)
 *   pinned  --cdp --pin-tab on a throwaway headless Chrome on a free port (the shared-browser path)
 * Every host resolves to 127.0.0.1 (--host-resolver-rules), so nothing leaves the machine.
 * Prints one line per case and exits 1 when any case is not what the decision table says.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AgentBrowserEngine, type Exec } from "../src/adapters/engine/agentBrowser";
import { browserWsUrl, pageTargets } from "../src/adapters/engine/cdpBrowser";
import type { NewTabReport, Step } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";

const SHARED_CDP_PORT = 9222;
const RESOLVE_ALL = "--host-resolver-rules=MAP * 127.0.0.1";

function page(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
}

function serve(): Promise<{ server: http.Server; port: number }> {
  let port = 0;
  const server = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    const routes: Record<string, string> = {
      "/": page(
        "Shop",
        `<a href="/receipt" target="_blank">Receipt</a>
         <a href="/receipt-2" target="_blank" rel="noopener noreferrer">Receipt noopener</a>
         <button onclick="window.open('/login?popup=1','auth','width=420,height=520')">Sign in</button>
         <a href="about:blank" target="_blank">Blank</a>
         <a href="/" target="_blank">Same page</a>
         <a href="http://ad.doubleclick.net:${port}/ad" target="_blank">Ad</a>
         <a href="http://localhost:${port}/admin" target="_blank">Internal</a>
         <button onclick="window.open('/partner'); location.href='/thanks'">Both</button>`,
      ),
      "/receipt": page("Receipt", "Receipt 1"),
      "/receipt-2": page("Receipt 2", "Receipt 2"),
      "/login": page("Sign in", `<button onclick="window.close()">Done</button>`),
      "/thanks": page("Thanks", "Thanks"),
      "/partner": page("Partner offer", "Offer"),
      "/ad": page("Ad", "Ad"),
      "/admin": page("Admin", "Admin"),
    };
    res.writeHead(routes[p] ? 200 : 404, { "content-type": "text/html" });
    res.end(routes[p] ?? "not found");
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve({ server, port });
    }),
  );
}

function agentBrowserBin(): string {
  return execFileSync("which", ["agent-browser"], { encoding: "utf8" }).trim().split("\n")[0];
}

function makeExec(extra: string[]): Exec {
  const bin = agentBrowserBin();
  return (args) =>
    new Promise((resolve) => {
      const child = spawn(bin, [...extra, ...args]);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
}

function chromePath(): string {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = path.join(os.homedir(), ".agent-browser", "browsers");
  const dir = fs.readdirSync(root).filter((d) => d.startsWith("chrome-")).sort().pop();
  if (!dir) throw new Error("no Chrome under ~/.agent-browser/browsers; set CHROME_PATH");
  return path.join(root, dir, "chrome");
}

async function freePort(): Promise<number> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/** A throwaway headless Chrome with a DevTools port (never the shared 9222). */
async function launchChrome(dir: string): Promise<{ proc: ChildProcess; port: number }> {
  const port = await freePort();
  if (port === SHARED_CDP_PORT) throw new Error("refusing the shared browser's port");
  const proc = spawn(chromePath(), [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dir}`,
    "--no-first-run",
    RESOLVE_ALL,
    "about:blank",
  ]);
  for (let i = 0; i < 50; i++) {
    try {
      await browserWsUrl(String(port));
      return { proc, port };
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  proc.kill();
  throw new Error("Chrome did not start");
}

interface Case {
  name: string;
  click: string;
  expect: { decision: NewTabReport["decision"]; reason: NewTabReport["reason"]; nowAt: string };
  /** Steps after the click, and where the session must be then. */
  then?: { steps: Step[]; nowAt: string };
}

function cases(base: string): Case[] {
  return [
    { name: "target=_blank link", click: "Receipt", expect: { decision: "focused", reason: "opened_for_this", nowAt: `${base}/receipt` } },
    {
      name: "noopener link",
      click: "Receipt noopener",
      expect: { decision: "focused", reason: "opened_for_this", nowAt: `${base}/receipt-2` },
    },
    {
      name: "window.open sign-in pop-up, closes itself",
      click: "Sign in",
      expect: { decision: "focused", reason: "auth_popup", nowAt: `${base}/login?popup=1` },
      then: {
        steps: [{ action: "click", role: "button", name: "Done" }, { action: "press", key: "Escape" }],
        nowAt: `${base}/`,
      },
    },
    { name: "about:blank tab", click: "Blank", expect: { decision: "closed", reason: "blank", nowAt: `${base}/` } },
    { name: "same page in a new tab", click: "Same page", expect: { decision: "closed", reason: "duplicate", nowAt: `${base}/` } },
    { name: "ad host", click: "Ad", expect: { decision: "closed", reason: "ad_host", nowAt: `${base}/` } },
    { name: "refused origin (localhost)", click: "Internal", expect: { decision: "closed", reason: "gate_refused", nowAt: `${base}/` } },
    {
      name: "opens a tab and moves its own page",
      click: "Both",
      expect: { decision: "focused", reason: "unclear", nowAt: `${base}/partner` },
      then: { steps: [{ action: "tab", op: "back" }], nowAt: `${base}/thanks` },
    },
  ];
}

async function runMode(mode: "own" | "pinned", port: number, tmp: string): Promise<boolean> {
  const base = `http://shop.test:${port}`;
  const gate = new DeterministicGate({ shopUrl: base });
  const refuseNewTab = (url: string) => {
    const check = gate.checkOrigin(url, true);
    return check.allowed ? null : (check.reason ?? "blocked");
  };
  const session = `tabs-drill-${mode}-${process.pid}`;
  let chrome: { proc: ChildProcess; port: number } | null = null;
  let engine: AgentBrowserEngine;
  if (mode === "pinned") {
    chrome = await launchChrome(path.join(tmp, "chrome"));
    engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: "", session, cdp: String(chrome.port), exec: makeExec([]), refuseNewTab,
    });
  } else {
    engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: path.join(tmp, "profile"), session, headless: true,
      exec: makeExec(["--args", RESOLVE_ALL]), refuseNewTab,
    });
  }
  let allOk = true;
  try {
    await engine.start();
    for (const c of cases(base)) {
      await engine.open(`${base}/`);
      const started = Date.now();
      const [outcome] = await engine.act([{ action: "click", role: c.click === "Sign in" || c.click === "Both" ? "button" : "link", name: c.click }]);
      const ms = Date.now() - started;
      const report = outcome.newTabs?.[0];
      let now = await engine.url();
      let ok = outcome.ok && report?.decision === c.expect.decision && report?.reason === c.expect.reason && now === c.expect.nowAt;
      let line = `${mode.padEnd(6)} ${c.name.padEnd(42)} ${report ? `${report.decision} (${report.reason}${report.detail ? `: ${report.detail}` : ""})` : `no new tab${outcome.ok ? "" : `, failed: ${outcome.error}`}`}; now at ${now}; click ${ms} ms`;
      if (c.then) {
        for (const step of c.then.steps) await engine.act([step]);
        now = await engine.url();
        ok = ok && now === c.then.nowAt;
        line += `; then at ${now}`;
      }
      console.log(`${ok ? "ok  " : "FAIL"} ${line}`);
      allOk &&= ok;
      await engine.releaseTabs();
    }
    if (chrome) {
      // After stop only Chrome's own first tab may remain: every tab the session had is closed.
      await engine.stop();
      const left = (await pageTargets(await browserWsUrl(String(chrome.port)))).map((t) => t.url);
      const clean = left.every((u) => u === "about:blank") && left.length <= 1;
      console.log(`${clean ? "ok  " : "FAIL"} ${mode.padEnd(6)} tabs left after stop: ${JSON.stringify(left)}`);
      allOk &&= clean;
    }
  } finally {
    await engine.stop().catch(() => undefined);
    if (chrome && chrome.proc.exitCode === null) {
      const exited = new Promise((r) => chrome!.proc.once("exit", r));
      chrome.proc.kill();
      await exited;
    }
  }
  return allOk;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tabs-drill-"));
  const { server, port } = await serve();
  let ok = true;
  try {
    for (const mode of ["own", "pinned"] as const) ok = (await runMode(mode, port, tmp)) && ok;
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log(ok ? "tabs drill: all cases as decided" : "tabs drill: some cases failed");
  process.exit(ok ? 0 : 1);
}

void main();
