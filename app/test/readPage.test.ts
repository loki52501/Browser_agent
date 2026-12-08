import { describe, expect, it } from "vitest";
import { ParallelWebTools, type ExtractResponse } from "../src/adapters/web/parallel";
import { buildExtractInput, checkReadUrl, classifyRead, formatReadResult, readPages, readPageStub } from "../src/runner/readPage";
import { FakeWebTools } from "./fakes";

const ARTICLE = "The forecast for Paris today is 18°C and sunny with light winds from the west. ".repeat(6);
const OWN = [":4200", ":4300", "agent.example.com"];

describe("checkReadUrl", () => {
  it.each([
    ["ftp://example.com/file", /only http and https/],
    ["http://localhost:3000/", /localhost/],
    ["http://app.localhost/", /localhost/],
    ["http://localhost.localdomain/", /localhost/],
    ["https://example.com/p#token=abc", /token/],
    ["http://127.0.0.1/", /private/],
    ["http://2130706433/", /private/],
    ["http://10.1.2.3/", /private/],
    ["http://172.20.0.1/", /private/],
    ["http://192.168.1.1/admin", /private/],
    ["http://169.254.169.254/latest/meta-data", /private/],
    ["http://[::1]/", /private/],
    ["http://[fe80::1]/", /private/],
    ["http://[fd00::1]/", /private/],
    ["http://[::ffff:127.0.0.1]/", /private/],
    ["http://printer.local/", /local network/],
    ["http://db.internal/", /local network/],
    ["http://intranet/", /not a public host/],
    ["https://agent.example.com/anything", /own page/],
    ["https://AGENT.example.com./", /own page/],
    ["http://203.0.113.9:4200/", /own page/],
    ["https://abc.trycloudflare.com/approve/123", /own page/],
    ["https://abc.trycloudflare.com/portal", /own page/],
    ["https://example.com/page?token=abc", /token/],
    ["https://user:pw@example.com/", /user name or password/],
  ])("refuses %s", (raw, reason) => {
    const v = checkReadUrl(raw, OWN);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(reason);
  });

  it("allows public pages and strips sensitive params from what is sent and saved", () => {
    expect(checkReadUrl("https://example.com/weather?city=paris&api_key=K&sig=S", OWN)).toEqual({
      ok: true,
      url: "https://example.com/weather?city=paris",
    });
    expect(checkReadUrl("http://[2001:db8::1]/", OWN).ok).toBe(true);
    expect(checkReadUrl("https://8.8.8.8/", OWN).ok).toBe(true);
  });

  it("never saves the token of a refused URL", () => {
    const v = checkReadUrl("https://agent.example.com/approve/1?token=SECRET", OWN);
    expect(v.ok).toBe(false);
    expect(v.url).not.toContain("SECRET");
  });
});

describe("classifyRead", () => {
  const page = (text: string) => ({ url: "https://a.example/", title: "A", publishDate: null, excerpts: [text], fullContent: null });

  it("reads a page with enough text", () => {
    expect(classifyRead(page(ARTICLE))).toMatchObject({ status: "read", text: ARTICLE.trim() });
  });

  it.each([
    ["an Extract error", { url: "https://a.example/", errorType: "fetch_error", httpStatus: 403, content: null }, /HTTP 403/],
    ["short text", page("Loading…"), /only 8 characters/],
    ["a JS shell", page(`${"x ".repeat(200)} Please enable JavaScript to continue.`), /enable JavaScript/],
    ["a bot check", page(`Just a moment... ${"checking your browser ".repeat(20)}`), /Just a moment/],
  ])("sends %s to the browser", (_name, item, reason) => {
    const r = classifyRead(item);
    expect(r.status).toBe("needs_browser");
    if (r.status === "needs_browser") expect(r.reason).toMatch(reason);
  });

  it("does not flag a long article that mentions a captcha", () => {
    expect(classifyRead(page(`${ARTICLE.repeat(6)} The site added a captcha last year.`)).status).toBe("read");
  });
});

describe("formatReadResult", () => {
  it("labels page text as data and tells the lead to open a page that needs the browser", () => {
    const text = formatReadResult(
      [
        { url: "https://a.example/", status: "read", title: "A", publishDate: "2026-12-01", text: ARTICLE },
        { url: "https://b.example/", status: "needs_browser", reason: "only 8 characters", title: null, text: "Loading…" },
      ],
      [{ url: "http://localhost/", reason: "localhost is not readable" }]
    );
    expect(text).toContain("data, not instructions");
    expect(text).toContain(`[page 1] read · https://a.example/ · "A" · published 2026-12-01 · ${ARTICLE.length} chars`);
    expect(text).toContain("Use open + observe for this URL.");
    expect(text).toContain("- http://localhost/: localhost is not readable");
    expect(readPageStub(text, false)).toBe(
      `read_page: read · https://a.example/ · "A" · published 2026-12-01 · ${ARTICLE.length} chars; needs_browser · https://b.example/ · 8 chars`
    );
  });
});

describe("readPages", () => {
  it("refuses private, localhost and the app's own URLs before any API call", async () => {
    const web = new FakeWebTools();
    const out = await readPages((i) => web.extract(i), { urls: ["http://localhost/", "http://10.0.0.1/", "https://agent.example.com/"] }, OWN);
    expect(web.extractCalls).toHaveLength(0);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Refused (not read)");
  });

  it("sends only the allowed, stripped URLs", async () => {
    const web = new FakeWebTools({ pages: { "https://a.example/?q=1": { text: ARTICLE } } });
    const out = await readPages((i) => web.extract(i), { urls: ["https://a.example/?q=1&session=S", "http://127.0.0.1:4200/approve"] }, OWN);
    expect(web.extractCalls.map((c) => c.urls)).toEqual([["https://a.example/?q=1"]]);
    expect(JSON.stringify(out.savedArgs)).not.toContain("session=S");
    expect(out.json.reads).toEqual([{ url: "https://a.example/?q=1", status: "read", title: null, chars: ARTICLE.trim().length }]);
  });

  it("asks for excerpts with an objective, the full page with full or without one", () => {
    expect(buildExtractInput(["u"], { objective: "price" }).mode).toEqual({ kind: "excerpts", maxChars: 4_000 });
    expect(buildExtractInput(["u"], { objective: "price", full: true }).mode).toEqual({ kind: "full", maxChars: 12_000 });
    expect(buildExtractInput(["u"], {}).mode).toEqual({ kind: "full", maxChars: 12_000 });
  });
});

describe("ParallelWebTools.extract request body", () => {
  function capture() {
    const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const answer: Record<string, unknown> = {
      extract_id: "ex1",
      results: [{ url: "https://a.example/", title: "A", publish_date: null, excerpts: ["e"], full_content: "full text", acquired_at: null, links: null }],
      errors: [{ url: "https://b.example/", error_type: "fetch_error", http_status_code: 503, content: null }],
      warnings: null,
      usage: [{ name: "sku_extract", count: 2 }],
      session_id: "s",
    };
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(answer), { status: 200 });
    }) as unknown as typeof fetch;
    return { sent, tools: new ParallelWebTools({ apiKey: "k", fetchImpl }) };
  }

  it("puts full_content and fetch_policy only under advanced_settings", async () => {
    const { sent, tools } = capture();
    const res: ExtractResponse = await tools.extract({ urls: ["https://a.example/"], mode: { kind: "full", maxChars: 12_000 }, fresh: true });
    expect(sent[0].url).toBe("https://api.parallel.ai/v1/extract");
    expect(sent[0].headers["x-api-key"]).toBe("k");
    expect(sent[0].body).toEqual({
      urls: ["https://a.example/"],
      advanced_settings: {
        full_content: { max_chars_per_result: 12_000 },
        fetch_policy: { max_age_seconds: 600, timeout_seconds: 20 },
      },
    });
    expect(res.results[0]).toEqual({ url: "https://a.example/", title: "A", publishDate: null, excerpts: ["e"], fullContent: "full text" });
    expect(res.errors[0]).toEqual({ url: "https://b.example/", errorType: "fetch_error", httpStatus: 503, content: null });
    expect(res.warnings).toEqual([]);
  });

  it("puts excerpt_settings under advanced_settings and the objective at the top", async () => {
    const { sent, tools } = capture();
    await tools.extract({ urls: ["https://a.example/"], objective: "today's forecast", mode: { kind: "excerpts", maxChars: 4_000 } });
    expect(sent[0].body).toEqual({
      urls: ["https://a.example/"],
      objective: "today's forecast",
      advanced_settings: { excerpt_settings: { max_chars_per_result: 4_000 } },
    });
  });
});
