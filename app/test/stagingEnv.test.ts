import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { EXAMPLE_PATH, loadStagingConfig, parseEnvFile } from "../scripts/staging/env";
import { isInternalHost } from "../scripts/staging/egress";

const example = () => ({ ...parseEnvFile(EXAMPLE_PATH), DATABASE_URL: "postgres://u:p@127.0.0.1:55432/agent_app_staging" });

describe("staging env", () => {
  it("accepts the committed example once DATABASE_URL names the staging database", () => {
    expect(fs.existsSync(EXAMPLE_PATH)).toBe(true);
    const cfg = loadStagingConfig(example());
    expect([cfg.shopPort, cfg.panelPort, cfg.publicPort]).toEqual([5100, 5200, 5300]);
  });

  it.each([
    ["a live port", { PANEL_PORT: "4200" }, "port 4200 belongs to the live app"],
    ["the live database", { DATABASE_URL: "postgres://u:p@127.0.0.1:55432/agent_app" }, "must name database agent_app_staging"],
    ["the owner's browser", { BROWSER_CDP: "9222" }, "BROWSER_CDP must be empty"],
    ["a Telegram token", { TELEGRAM_BOT_TOKEN: "123:abc" }, "TELEGRAM_BOT_TOKEN must be empty"],
    ["a Vapi outbound key", { VAPI_API_KEY: "k" }, "VAPI_API_KEY must be empty"],
  ])("refuses %s", (_name, override, message) => {
    expect(() => loadStagingConfig({ ...example(), ...override })).toThrow(message);
  });
});

describe("staging egress fence", () => {
  it.each(["127.0.0.1", "localhost", "10.1.2.3", "192.168.1.1", "169.254.169.254", "100.101.102.103", "[::1]", "metadata.google.internal"])("treats %s as internal", (host) => {
    expect(isInternalHost(host)).toBe(true);
  });

  it.each(["example.com", "8.8.8.8", "172.32.0.1"])("treats %s as external", (host) => {
    expect(isInternalHost(host)).toBe(false);
  });
});
