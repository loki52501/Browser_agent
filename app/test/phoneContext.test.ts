import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { formatPhoneContext, normaliseFactKey, PhoneContextService } from "../src/channels/phoneContext";
import { createVapiRouter, VAPI_SYSTEM_PROMPT, VAPI_TOOLS } from "../src/channels/vapi";
import { anyCaller } from "./fakes";
import type { EpisodeRecord, PersonaFact } from "../src/model/types";

const now = new Date("2026-12-03T23:00:00.000Z");
const fact = (key: string, value: string): PersonaFact => ({ key, value, source: "phone", createdAt: "", updatedAt: "" });
const episode = (o: Partial<EpisodeRecord>): EpisodeRecord =>
  ({
    id: "e",
    kind: "task",
    conversationId: "c",
    taskId: "t",
    channel: "phone",
    goal: "Compare Avengers seats at three SF theaters",
    status: "done",
    summary: "Regal Stonestown ScreenX 5:30p has row 1 open.",
    createdAt: "2026-12-03T22:17:00.000Z",
    ...o,
  }) as EpisodeRecord;

describe("phone context", () => {
  it("tells the voice assistant the owner's details, what the browser is doing and recent results", () => {
    const text = formatPhoneContext([fact("name", "Lokesh"), fact("home_zip", "94103")], "idle", [episode({})], now);
    expect(text).toContain("- home_zip: 94103");
    expect(text).toContain("- name: Lokesh");
    expect(text).toContain("Browser now: idle");
    expect(text).toContain("43 min ago, done: Compare Avengers seats at three SF theaters");
    expect(text).toContain("Regal Stonestown ScreenX 5:30p has row 1 open.");
  });

  it("says no details are saved yet so the assistant asks and remembers", () => {
    expect(formatPhoneContext([], "idle", [], now)).toContain("none saved yet");
  });

  it("normalises spoken detail names and refuses secrets without throwing", async () => {
    expect(normaliseFactKey("Home Zip code")).toBe("home_zip_code");
    const saved: Array<[string, string]> = [];
    const svc = new PhoneContextService({
      listFacts: async () => [],
      setFact: async (k, v) => {
        if (/\d{13,}/.test(v)) throw new Error("looks like a card number");
        saved.push([k, v]);
      },
      recentEpisodes: async () => [],
      currentActivity: async () => "idle",
    });
    expect(await svc.remember("Seat preference", " middle rows ")).toBe("Saved seat_preference.");
    expect(saved).toEqual([["seat_preference", "middle rows"]]);
    expect(await svc.remember("card", "4111111111111111")).toContain("Not saved");
  });

  it("offers get_context and remember to the voice assistant and tells it to load context first", () => {
    const names = (VAPI_TOOLS as Array<{ function?: { name: string } }>).map((t) => t.function?.name);
    expect(names).toEqual(expect.arrayContaining(["get_context", "remember", "start_task"]));
    expect(VAPI_SYSTEM_PROMPT).toContain("call get_context");
  });

  it("answers get_context and remember tool calls on the Vapi webhook", async () => {
    const saved: Array<[string, string]> = [];
    const router = createVapiRouter({
      secret: "s3cret",
      callerOf: anyCaller({
        runner: {} as never,
        context: new PhoneContextService({
          listFacts: async () => saved.map(([k, v]) => fact(k, v)),
          setFact: async (k, v) => {
            saved.push([k, v]);
          },
          recentEpisodes: async () => [],
          currentActivity: async () => "idle",
        }),
      }),
    });
    const call = (toolCallList: unknown[]) => {
      const payload = JSON.stringify({ message: { type: "tool-calls", toolCallList } });
      const req = Object.assign(Readable.from([Buffer.from(payload, "utf8")]), {
        url: "/vapi",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          "x-vapi-secret": "s3cret",
        },
      });
      return new Promise<unknown>((resolve, reject) => {
        const res = {
          statusCode: 200,
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          json(body: unknown) {
            resolve(body);
            return this;
          },
          setHeader() {
            return this;
          },
          getHeader() {
            return undefined;
          },
        };
        router(req as never, res as never, (err?: unknown) => reject(err ?? new Error("Route not handled")));
      });
    };
    expect(await call([{ id: "1", function: { name: "remember", arguments: { key: "Home zip", value: "94103" } } }])).toEqual({
      results: [{ toolCallId: "1", result: "Saved home_zip." }],
    });
    const ctx = (await call([{ id: "2", function: { name: "get_context", arguments: {} } }])) as {
      results: Array<{ result: string }>;
    };
    expect(ctx.results[0].result).toContain("- home_zip: 94103");
  });
});
