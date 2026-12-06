import { describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";

function recorder() {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, exec };
}

describe("AgentBrowserEngine with cdp", () => {
  it("attaches to the running browser in a pinned tab, keeps it live, and closes only its tab", async () => {
    const { calls, exec } = recorder();
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "/ignored",
      profileDir: "/ignored",
      session: "helper-x",
      cdp: "9222",
      exec,
    });
    await engine.start();
    await engine.open("https://example.com/");
    await engine.stop();
    for (const c of calls) {
      expect(c.slice(0, 5)).toEqual(["--session", "helper-x", "--cdp", "9222", "--pin-tab"]);
      expect(c).not.toContain("--headed");
      expect(c).not.toContain("--profile");
      expect(c).not.toContain("--executable-path");
    }
    expect(calls.map((c) => c.slice(5).join(" "))).toEqual([
      "open about:blank",
      "tab keep live",
      "open https://example.com/",
      "tab close",
      "close",
    ]);
  });

  it("without cdp launches its own headed browser as before", async () => {
    const { calls, exec } = recorder();
    const engine = new AgentBrowserEngine({ allowedOrigin: "*", chromePath: "", profileDir: "/tmp/p", session: "s", exec });
    await engine.open("https://example.com/");
    expect(calls[0]).toEqual(["--session", "s", "--profile", "/tmp/p", "--headed", "open", "about:blank"]);
    expect(calls.some((c) => c.includes("keep"))).toBe(false);
  });

  it("opens a new tab and retries when its pinned tab was closed (tab_gone)", async () => {
    const calls: string[] = [];
    let gone = true;
    const exec = async (args: string[]) => {
      const cmd = args.slice(5).join(" ");
      calls.push(cmd);
      if (cmd === "tab new about:blank") gone = false;
      if (gone && !cmd.startsWith("tab new"))
        return { code: 1, stdout: "", stderr: "✗ tab_gone: bound tab is gone (target X)" };
      return { code: 0, stdout: "https://example.com/", stderr: "" };
    };
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: "/x", session: "agent-app", cdp: "9222", exec,
    });
    expect(await engine.url()).toBe("https://example.com/");
    expect(calls).toEqual(["get url", "tab new about:blank", "tab keep live", "get url"]);
  });

  it("closes its tab on stop even when it never called open()", async () => {
    const calls: string[] = [];
    const exec = async (args: string[]) => {
      calls.push(args.slice(5).join(" "));
      return { code: 0, stdout: "about:blank", stderr: "" };
    };
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*", chromePath: "", profileDir: "/x", session: "helper-y", cdp: "9222", exec,
    });
    await engine.url();
    await engine.stop();
    expect(calls).toEqual(["get url", "tab close", "close"]);
  });
});
