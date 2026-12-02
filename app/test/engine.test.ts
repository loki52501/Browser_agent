import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentBrowserEngine, buildCommand } from "../src/adapters/engine/agentBrowser";
import { filterElementsByQuery, redactSnapshot } from "../src/adapters/engine/redaction";
import { parseSnapshot, resolveStep } from "../src/adapters/engine/snapshotParser";

const formatA = `@e1 [heading] "Willow & Co. Cricket Store" [level=1]
@e2 [link] "Grade-A English Willow Bat"
@e3 [button] "Add to cart"`;
const formatB = `- heading "Willow & Co. Cricket Store" [ref=e1] [level=1]
- link "Grade-A English Willow Bat" [ref=e2]
- button "Add to cart" [ref=e3]`;

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function engineWith(
  replies: Record<string, string>,
  opts?: {
    allowedOrigin?: string;
    onScreenshot?: (filePath: string) => void;
    failCommand?: string;
  },
) {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    if (opts?.failCommand && args.includes(opts.failCommand)) {
      return { code: 1, stdout: "", stderr: "command failed" };
    }
    if (args.includes("screenshot") && opts?.onScreenshot) {
      const idx = args.indexOf("screenshot");
      const targetPath = args[idx + 1];
      if (targetPath) {
        opts.onScreenshot(targetPath);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    const key = Object.keys(replies).find((k) => args.includes(k)) ?? "";
    return { code: 0, stdout: replies[key] ?? "", stderr: "" };
  };
  const engine = new AgentBrowserEngine({
    allowedOrigin: opts?.allowedOrigin ?? "http://127.0.0.1:4100",
    chromePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    profileDir: "C:\\demo dir\\.profile",
    session: "demo",
    exec,
  });
  return { engine, calls };
}

describe("parseSnapshot", () => {
  it.each([
    ["@-first", formatA],
    ["dash", formatB],
  ])("reads the %s format", (_n, text) => {
    expect(parseSnapshot(text)).toEqual([
      { ref: "@e1", role: "heading", name: "Willow & Co. Cricket Store" },
      { ref: "@e2", role: "link", name: "Grade-A English Willow Bat" },
      { ref: "@e3", role: "button", name: "Add to cart" },
    ]);
  });

  it("skips lines it does not understand", () => {
    expect(parseSnapshot('garbage\n@e9 [button] "Pay ₹18,500"')).toEqual([
      { ref: "@e9", role: "button", name: "Pay ₹18,500" },
    ]);
  });

  it("handles indented dash lines, hints, and escaped quotes", () => {
    const text = [
      '  - button "Say \\"Hi\\"" [ref=e10] hint="greet"',
      '@e11 [textbox] "Full name" hint="name"',
    ].join("\n");
    expect(parseSnapshot(text)).toEqual([
      { ref: "@e10", role: "button", name: 'Say "Hi"' },
      { ref: "@e11", role: "textbox", name: "Full name" },
    ]);
  });

  it("handles comma-separated bracket attributes, trailing colons, and option lines", () => {
    const text = [
      '- heading "Grade-A English Willow Bat" [level=1, ref=e2]',
      '- combobox "Size" [expanded=false, ref=e5]: Short Handle (SH)',
      '  - option "Short Handle (SH)" [selected, ref=e7]',
      '  - option "Long Handle (LH)" [ref=e8]',
      '  - option "Harrow"',
      '- button "Add to cart" [ref=e6]',
    ].join("\n");
    const parsed = parseSnapshot(text);
    expect(parsed).toEqual([
      { ref: "@e2", role: "heading", name: "Grade-A English Willow Bat" },
      { ref: "@e5", role: "combobox", name: "Size" },
      { ref: "@e7", role: "option", name: "Short Handle (SH)" },
      { ref: "@e8", role: "option", name: "Long Handle (LH)" },
      { ref: "", role: "option", name: "Harrow" },
      { ref: "@e6", role: "button", name: "Add to cart" },
    ]);
    expect(
      resolveStep(parsed, {
        action: "select",
        role: "combobox",
        name: "Size",
        value: "Short Handle (SH)",
      }),
    ).toEqual({ ref: "@e5" });
    expect(
      resolveStep(parsed, { action: "click", role: "option", name: "Harrow" }),
    ).toEqual({ error: 'not found: option "Harrow"' });
  });

  it("parses optional input values when present in snapshot lines", () => {
    const text = [
      '@e1 [textbox] "Full name" value="Asha Rao"',
      '- textbox "Password" [ref=e2] value="s3cr3t"',
      '- textbox "OTP" [ref=e3, value=482910]',
      '- textbox "Email" [ref=e4]: asha@example.com',
    ].join("\n");
    expect(parseSnapshot(text)).toEqual([
      { ref: "@e1", role: "textbox", name: "Full name", value: "Asha Rao" },
      { ref: "@e2", role: "textbox", name: "Password", value: "s3cr3t" },
      { ref: "@e3", role: "textbox", name: "OTP", value: "482910" },
      { ref: "@e4", role: "textbox", name: "Email", value: "asha@example.com" },
    ]);
  });
});

describe("resolveStep", () => {
  const els = parseSnapshot(`${formatA}\n@e4 [button] "Add to cart"`);

  it("finds an exact, unique match", () => {
    expect(
      resolveStep(els, { action: "click", role: "link", name: "Grade-A English Willow Bat" }),
    ).toEqual({ ref: "@e2" });
  });

  it("refuses a near match", () => {
    expect(
      resolveStep(els, { action: "click", role: "link", name: "English Willow Bat" }),
    ).toEqual({ error: 'not found: link "English Willow Bat"' });
  });

  it("refuses an ambiguous match", () => {
    expect(resolveStep(els, { action: "click", role: "button", name: "Add to cart" })).toEqual({
      error: 'ambiguous: button "Add to cart"',
    });
  });

  // The act tool tells the model `nth` is a zero-based match index.
  it("picks duplicates by zero-based nth", () => {
    const dupes = parseSnapshot(
      ['- button "Check Seats" [ref=e10]', '- button "Check Seats" [ref=e11]', '- button "Check Seats" [ref=e12]'].join("\n"),
    );
    const pick = (nth: number) => resolveStep(dupes, { action: "click", role: "button", name: "Check Seats", nth });
    expect(pick(0)).toEqual({ ref: "@e10" });
    expect(pick(1)).toEqual({ ref: "@e11" });
    expect(pick(2)).toEqual({ ref: "@e12" });
    expect(pick(3)).toEqual({ error: 'not found: button "Check Seats" [#3]' });
    expect(resolveStep(els, { action: "click", role: "link", name: "Grade-A English Willow Bat", nth: 0 })).toEqual({ ref: "@e2" });
  });
});

describe("filterElementsByQuery", () => {
  const elements = parseSnapshot([
    '@e1 [heading] "Checkout"',
    '@e2 [textbox] "Shipping address"',
    '@e3 [button] "Add to cart"',
    '@e4 [link] "View Cart"',
    '@e5 [button] "Continue to payment"',
  ].join("\n"));

  it("narrows controls by case-insensitive substring or tokens and preserves @eN refs", () => {
    expect(filterElementsByQuery(elements, "cart")).toEqual([
      { ref: "@e3", role: "button", name: "Add to cart" },
      { ref: "@e4", role: "link", name: "View Cart" },
    ]);
    expect(filterElementsByQuery(elements, "button payment")).toEqual([
      { ref: "@e5", role: "button", name: "Continue to payment" },
    ]);
  });

  it("returns all elements when query is empty or undefined", () => {
    expect(filterElementsByQuery(elements)).toEqual(elements);
    expect(filterElementsByQuery(elements, "   ")).toEqual(elements);
  });
});

describe("redactSnapshot", () => {
  it("redacts password, card number, CVV, expiry, routing/account, and OTP values", () => {
    const res = redactSnapshot({
      url: "https://shop.example/checkout",
      title: "Checkout",
      elements: [
        { ref: "@e1", role: "textbox", name: 'textbox "Password" value="hunter2"' },
        { ref: "@e2", role: "textbox", name: "CVV", value: "842" },
        { ref: "@e3", role: "textbox", name: "One-time code", value: "482910" },
        { ref: "@e4", role: "textbox", name: "Card number: 4111 2222 3333 4444" },
      ],
      pageText: [
        "Passcode: 998877",
        "PIN: 4321",
        "Card number: 4111-1111-1111-1111  Expiry: 12/28  CVC: 999",
        "Routing number: 021000021",
        "Account number: 9876543210",
        "Your 2FA code is 654321",
        "Backup PAN 4000123456789010",
      ].join("\n"),
    });

    expect(res.hasSensitiveValue).toBe(true);
    expect(res.elements).toEqual([
      { ref: "@e1", role: "textbox", name: 'textbox "Password" value="[REDACTED]"' },
      { ref: "@e2", role: "textbox", name: "CVV", value: "[REDACTED]" },
      { ref: "@e3", role: "textbox", name: "One-time code", value: "[REDACTED]" },
      { ref: "@e4", role: "textbox", name: "Card number: [REDACTED]" },
    ]);
    expect(res.pageText).toBe(
      [
        "Passcode: [REDACTED]",
        "PIN: [REDACTED]",
        "Card number: [REDACTED]  Expiry: [REDACTED]  CVC: [REDACTED]",
        "Routing number: [REDACTED]",
        "Account number: [REDACTED]",
        "Your 2FA code is [REDACTED]",
        "Backup PAN [REDACTED]",
      ].join("\n"),
    );
    expect(res.redactedFields).toEqual(
      expect.arrayContaining([
        "Password",
        "CVV",
        "One-time code",
        "Card number",
        "Passcode",
        "PIN",
        "Expiry",
        "CVC",
        "Routing number",
        "Account number",
        "2FA code",
        "card_number",
      ]),
    );
  });

  it("keeps hasSensitiveValue false when sensitive fields are empty or absent", () => {
    const res = redactSnapshot({
      url: "https://shop.example/login",
      title: "Sign in",
      elements: [
        { ref: "@e1", role: "textbox", name: "Password" },
        { ref: "@e2", role: "textbox", name: "PIN", value: "" },
        { ref: "@e3", role: "textbox", name: "Shipping address", value: "123 Main St" },
        { ref: "@e4", role: "textbox", name: "Zip code", value: "94107" },
        { ref: "@e5", role: "button", name: "My Account" },
      ],
      pageText: [
        "Sign in to your account",
        "Password:",
        "Enter your verification code",
        "Promo code: SAVE10",
        "Order total: $185.00",
      ].join("\n"),
    });

    expect(res.hasSensitiveValue).toBe(false);
    expect(res.redactedFields).toEqual([]);
    expect(res.elements[2]).toEqual({
      ref: "@e3",
      role: "textbox",
      name: "Shipping address",
      value: "123 Main St",
    });
    expect(res.pageText).toContain("Promo code: SAVE10");
  });
});

describe("buildCommand", () => {
  it("builds one argument array per step", () => {
    expect(buildCommand({ action: "click", role: "button", name: "Add to cart" }, "@e3")).toEqual([
      "click",
      "@e3",
    ]);
    expect(
      buildCommand(
        { action: "fill", role: "textbox", name: "Full name", value: "Asha Rao" },
        "@e5",
      ),
    ).toEqual(["fill", "@e5", "Asha Rao"]);
    expect(
      buildCommand(
        { action: "select", role: "combobox", name: "Size", value: "Short Handle (SH)" },
        "@e7",
      ),
    ).toEqual(["select", "@e7", "Short Handle (SH)", "--by", "label"]);
  });
});

describe("AgentBrowserEngine", () => {
  it("refuses to open another origin and runs nothing", async () => {
    const { engine, calls } = engineWith({});
    await expect(engine.open("https://example.com/")).rejects.toThrow(/origin/);
    expect(calls).toEqual([]);
  });

  it("passes paths with spaces as single arguments", async () => {
    const { engine, calls } = engineWith({});
    await engine.open("http://127.0.0.1:4100/");
    expect(calls[0]).toContain("C:\\demo dir\\.profile");
    expect(calls[0]).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  });

  it("stops at the first step that does not resolve, without running a batch", async () => {
    const { engine, calls } = engineWith({ snapshot: `@e3 [button] "Add to cart"` });
    const out = await engine.act([
      { action: "click", role: "button", name: "Add to cart" },
      { action: "click", role: "button", name: "Missing" },
      { action: "click", role: "button", name: "Add to cart" },
    ]);
    expect(out.map((o) => o.ok)).toEqual([false]);
    expect(out[0].error).toBe('not found: button "Missing"');
    expect(calls.some((c) => c.includes("batch"))).toBe(false);
  });

  it("runs resolved steps in one batch --bail --json call and maps results", async () => {
    const batchOut = JSON.stringify([
      { success: true, data: {} },
      { success: false, error: "element covered" },
    ]);
    const { engine, calls } = engineWith({
      snapshot: `@e5 [textbox] "Full name"\n@e7 [combobox] "Size"\n@e3 [button] "Add to cart"`,
      batch: batchOut,
    });
    const out = await engine.act([
      { action: "fill", role: "textbox", name: "Full name", value: "Asha Rao" },
      { action: "select", role: "combobox", name: "Size", value: "Short Handle (SH)" },
      { action: "click", role: "button", name: "Add to cart" },
    ]);
    const batchCall = calls.find((c) => c.includes("batch"));
    expect(batchCall).toBeDefined();
    expect(batchCall).toContain("--bail");
    expect(batchCall).toContain("--json");
    expect(batchCall).toContain('fill @e5 "Asha Rao"');
    expect(batchCall).toContain('select @e7 "Short Handle (SH)" --by label');
    expect(batchCall).toContain("click @e3");
    expect(out.map((o) => o.ok)).toEqual([true, false, false]);
    expect(out[1].error).toBe("element covered");
    expect(out[2].error).toBeDefined();
  });

  it("retries single DOM step after scrollintoview when outside viewport", async () => {
    let attempt = 0;
    const calls: string[][] = [];
    const engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "C:\\chrome.exe",
      profileDir: "C:\\profile",
      session: "s1",
      exec: async (args) => {
        calls.push(args);
        if (args.includes("snapshot")) {
          return { code: 0, stdout: `@e9 [button] "Place Order"`, stderr: "" };
        }
        if (args.includes("batch")) {
          attempt += 1;
          if (attempt === 1) {
            return {
              code: 1,
              stdout: JSON.stringify([{ success: false, error: "element is outside the viewport" }]),
              stderr: "",
            };
          }
          return { code: 0, stdout: JSON.stringify([{ success: true }]), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    const out = await engine.act([{ action: "click", role: "button", name: "Place Order" }]);
    expect(out.map((o) => o.ok)).toEqual([true]);
    expect(calls.some((c) => c.includes("scrollintoview") && c.includes("@e9"))).toBe(true);
  });

  it("reads elements, url, and title in snapshot()", async () => {
    const { engine } = engineWith({
      snapshot: `- heading "Willow & Co. Cricket Store" [ref=e1] [level=1]\n- link "Grade-A English Willow Bat" [ref=e2]`,
      url: "http://127.0.0.1:4100/\n",
      title: "Willow & Co. Cricket Store\n",
    });
    const snap = await engine.snapshot();
    expect(snap).toEqual({
      url: "http://127.0.0.1:4100/",
      title: "Willow & Co. Cricket Store",
      elements: [
        { ref: "@e1", role: "heading", name: "Willow & Co. Cricket Store" },
        { ref: "@e2", role: "link", name: "Grade-A English Willow Bat" },
      ],
    });
  });

  it("supports query filtering and screenshot capture when safe", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-snap-"));
    const shotPath = path.join(tmpDir, "nested", "shot.png");

    try {
      const { engine, calls } = engineWith(
        {
          snapshot: [
            '@e1 [heading] "Checkout"',
            '@e2 [textbox] "Password"',
            '@e3 [button] "Add to cart"',
          ].join("\n"),
          url: "http://127.0.0.1:4100/cart",
          title: "Cart",
          text: "Your cart is ready",
        },
        {
          onScreenshot: (filePath) => {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, TINY_PNG);
          },
        },
      );

      const snap = await engine.snapshot({
        query: "cart",
        includeScreenshot: true,
        screenshotPath: shotPath,
      });

      expect(snap.elements).toEqual([{ ref: "@e3", role: "button", name: "Add to cart" }]);
      expect(snap.pageText).toBe("Your cart is ready");
      expect(snap.screenshotPath).toBe(shotPath);
      expect(snap.screenshotBase64).toBe(TINY_PNG.toString("base64"));
      expect(snap.hasSensitiveValue).toBeUndefined();
      expect(fs.existsSync(shotPath)).toBe(true);
      expect(calls.some((c) => c.includes("screenshot"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("skips screenshot and redacts values when a sensitive field holds a value, even if filtered by query", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-redact-"));
    const shotPath = path.join(tmpDir, "blocked.png");

    try {
      const { engine, calls } = engineWith(
        {
          snapshot: [
            '@e1 [textbox] "Password" value="supersecret"',
            '@e2 [button] "Submit"',
          ].join("\n"),
          url: "https://bank.example/login",
          title: "Bank Login",
          text: "OTP: 482910\nWelcome",
        },
        {
          allowedOrigin: "*",
          onScreenshot: (filePath) => {
            fs.writeFileSync(filePath, TINY_PNG);
          },
        },
      );

      const snap = await engine.snapshot({
        query: "submit",
        includeScreenshot: true,
        screenshotPath: shotPath,
      });

      expect(snap.hasSensitiveValue).toBe(true);
      expect(snap.redactedFields).toEqual(["Password", "OTP"]);
      expect(snap.elements).toEqual([{ ref: "@e2", role: "button", name: "Submit" }]);
      expect(snap.pageText).toBe("OTP: [REDACTED]\nWelcome");
      expect(snap.screenshotPath).toBeUndefined();
      expect(snap.screenshotBase64).toBeUndefined();
      expect(fs.existsSync(shotPath)).toBe(false);
      expect(calls.some((c) => c.includes("screenshot"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("allows screenshot when a sensitive field is present on the page but empty", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-empty-sens-"));
    const shotPath = path.join(tmpDir, "allowed.png");

    try {
      const { engine, calls } = engineWith(
        {
          snapshot: [
            '@e1 [textbox] "Password" value=""',
            '@e2 [textbox] "CVV"',
            '@e3 [button] "Continue"',
          ].join("\n"),
          url: "https://shop.example/login",
          title: "Login",
          text: "Password:\nSign in to continue",
        },
        {
          allowedOrigin: "*",
          onScreenshot: (filePath) => {
            fs.writeFileSync(filePath, TINY_PNG);
          },
        },
      );

      const snap = await engine.snapshot({
        includeScreenshot: true,
        screenshotPath: shotPath,
      });

      expect(snap.hasSensitiveValue).toBeUndefined();
      expect(snap.redactedFields).toBeUndefined();
      expect(snap.screenshotPath).toBe(shotPath);
      expect(snap.screenshotBase64).toBe(TINY_PNG.toString("base64"));
      expect(fs.existsSync(shotPath)).toBe(true);
      expect(calls.some((c) => c.includes("screenshot"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never includes inserted text in insertText error messages", async () => {
    const { engine } = engineWith({}, { failCommand: "inserttext" });
    await expect(engine.insertText("top-secret-passcode")).rejects.toThrow("insertText failed (1)");
    await expect(engine.insertText("top-secret-passcode")).rejects.not.toThrow(/top-secret-passcode/);
  });
});
