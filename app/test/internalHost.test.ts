import { describe, expect, it } from "vitest";
import { DeterministicGate } from "../src/runner/gate";

describe("navigation to this machine or a private network", () => {
  const gate = new DeterministicGate({ shopUrl: "http://127.0.0.1:4100" });
  it.each([
    "http://127.0.0.1:4200/settings/api",
    "http://localhost:9222/json",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]:4200/",
    "http://10.0.0.5/",
    "http://100.124.120.67:6080/vnc.html",
    "http://metadata.google.internal/",
    "http://intranet/",
  ])("is blocked even with the real web on: %s", (url) => {
    expect(gate.checkOrigin(url, true).allowed).toBe(false);
  });
  it("still allows the configured test shop and public sites", () => {
    expect(gate.checkOrigin("http://127.0.0.1:4100/products", true).allowed).toBe(true);
    expect(gate.checkOrigin("https://www.fandango.com/", true).allowed).toBe(true);
  });
});
