import { describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { PUBLIC_RATE_RULES, rateLimit, securityHeaders } from "./guards";

async function serve(app: express.Express) {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

describe("public guards", () => {
  it("sends security headers and blocks framing", async () => {
    const app = express();
    app.use(securityHeaders());
    app.get("/x", (_q, r) => r.send("ok"));
    const s = await serve(app);
    const res = await fetch(`${s.base}/x`);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-powered-by")).toBeNull();
    await s.close();
  });

  it("returns 429 after 20 approval posts a minute from one IP, and keeps GETs open", async () => {
    let t = 0;
    const app = express();
    app.use(rateLimit(PUBLIC_RATE_RULES, () => t));
    app.all("/approve/a", (_q, r) => r.send("ok"));
    const s = await serve(app);
    const codes: number[] = [];
    for (let i = 0; i < 21; i++) codes.push((await fetch(`${s.base}/approve/a`, { method: "POST" })).status);
    expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true);
    expect(codes[20]).toBe(429);
    expect((await fetch(`${s.base}/approve/a`)).status).toBe(200);
    t += 60_000;
    expect((await fetch(`${s.base}/approve/a`, { method: "POST" })).status).toBe(200);
    await s.close();
  });

  it("returns 429 after 10 sign-in or invite posts a minute from one IP", async () => {
    const app = express();
    app.use(rateLimit(PUBLIC_RATE_RULES, () => 0));
    app.all(["/login", "/invite/t", "/account/email"], (_q, r) => r.send("ok"));
    const s = await serve(app);
    for (const path of ["/login", "/invite/t"]) {
      const codes: number[] = [];
      for (let i = 0; i < 11; i++) codes.push((await fetch(`${s.base}${path}`, { method: "POST" })).status);
      expect({ path, codes: codes.slice(9) }).toEqual({ path, codes: [200, 429] });
    }
    const account: number[] = [];
    for (let i = 0; i < 21; i++) account.push((await fetch(`${s.base}/account/email`, { method: "POST" })).status);
    expect(account.slice(19)).toEqual([200, 429]);
    expect((await fetch(`${s.base}/login`)).status).toBe(200);
    await s.close();
  });
});
