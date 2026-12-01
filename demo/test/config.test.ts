import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

describe("loadConfig", () => {
  it("uses defaults when nothing is set", () => {
    const c = loadConfig({});
    expect(c.shopPort).toBe(4100);
    expect(c.panelPort).toBe(4200);
    expect(c.vapiPort).toBe(4300);
    expect(c.approvalTimeoutMs).toBe(120000);
    expect(c.plannerModel).toBe("claude-opus-5-5");
    expect(c.chromePath).toContain("chrome.exe");
  });
  it("reads overrides and leaves missing secrets undefined", () => {
    const c = loadConfig({ SHOP_PORT: "5100", SHOP_CURRENCY: "$", TELEGRAM_BOT_TOKEN: "t" });
    expect(c.shopPort).toBe(5100);
    expect(c.shopCurrency).toBe("$");
    expect(c.telegramBotToken).toBe("t");
    expect(c.vapiApiKey).toBeUndefined();
  });
  it("rejects a port that is not a number", () => {
    expect(() => loadConfig({ SHOP_PORT: "abc" })).toThrow(/SHOP_PORT/);
  });
});
