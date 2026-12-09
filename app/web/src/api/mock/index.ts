/**
 * The mock API: the same interface as the HTTP client, answered from a seeded world.
 * `?mock=empty` serves a world with no requests and `?mock=fail` fails every read, so the empty
 * and error states can be seen; `?mock=slow` holds each answer for two seconds.
 */
import { ApiFailure, type Api } from "../types";
import * as agg from "./aggregate";
import { spanDetail } from "./payloads";
import { mockSecurity } from "./security";
import { createMockSettings } from "./settings";
import { buildWorld, type World } from "./world";

let world: World | null = null;
const mode = () => new URLSearchParams(location.search).get("mock");

function getWorld(): World {
  if (mode() === "empty") return { now: Date.now(), traces: [], spansByTrace: new Map(), spanById: new Map(), scripts: [], liveTraceId: null };
  world ??= buildWorld();
  return world;
}

async function answer<T>(fn: (w: World) => T | null, what = "That item"): Promise<T> {
  await new Promise((r) => setTimeout(r, mode() === "slow" ? 2000 : 120 + Math.random() * 180));
  if (mode() === "fail") throw new ApiFailure("GET /monitor/api answered 503: the telemetry store is not reachable (mock failure).", 503);
  const out = fn(getWorld());
  if (out === null) throw new ApiFailure(`${what} was not found. It may be older than the 180 days spans are kept.`, 404);
  return out;
}

const settings = createMockSettings();

export const mockApi: Api = {
  overview: (range) => answer((w) => agg.overview(w, range)),
  traces: (q) => answer((w) => agg.traces(w, q)),
  trace: (id) =>
    answer((w) => {
      const summary = w.traces.find((t) => t.traceId === id);
      if (!summary) return null;
      const spans = [...(w.spansByTrace.get(id) ?? [])].sort((a, b) => a.startedAt - b.startedAt);
      return { summary, spans, live: summary.status === "running" };
    }, "That trace"),
  span: (id) => answer((w) => spanDetail(w, id), "That span"),
  models: (range) => answer((w) => agg.models(w, range)),
  tools: (range) => answer((w) => agg.tools(w, range)),
  scripts: (q) => answer((w) => agg.scripts(w, q)),
  script: (id) => answer((w) => agg.script(w, id), "That script"),
  channels: (range) => answer((w) => agg.channels(w, range)),
  store: (range) => answer((w) => agg.store(w, range)),
  system: () => answer((w) => agg.system(w)),
  security: mockSecurity,
  settings,
};
