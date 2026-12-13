/**
 * Parallel's tap: each search, page read and decision is a `web` span (counted, not priced),
 * with what was asked (`action`) and what came back (`result`: addresses and titles, no page text).
 */
import type { WebTools } from "../../adapters/web/parallel";
import type { Telemetry } from "../Telemetry";
import { siteOf } from "./engine";

const MAX_LISTED = 20;

function short(text: string | null | undefined, max = 200): string {
  const t = text ?? "";
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export function traceWebTools(web: WebTools, telemetry: Telemetry): WebTools {
  return {
    search: (input) =>
      telemetry.span(
        { kind: "web", name: "search", inTraceOnly: true, attrs: { queries: input.queries.length, mode: input.mode ?? null, action: { queries: input.queries.slice(0, MAX_LISTED).map((q) => short(q)), ...(input.objective ? { objective: short(input.objective, 400) } : {}) } } },
        async (span) => {
          const res = await web.search(input);
          span.set({ results: res.results.length, result: { pages: res.results.slice(0, MAX_LISTED).map((r) => ({ url: short(r.url), title: short(r.title, 120) })) } });
          return res;
        },
      ),
    extract: (input) =>
      telemetry.span(
        {
          kind: "web",
          name: "extract",
          inTraceOnly: true,
          site: input.urls.length === 1 ? siteOf(input.urls[0]) : null,
          attrs: { urls: input.urls.length, full: input.mode.kind === "full", fresh: input.fresh === true, action: { urls: input.urls.slice(0, MAX_LISTED).map((u) => short(u)), ...(input.objective ? { objective: short(input.objective, 400) } : {}) } },
        },
        async (span) => {
          const res = await web.extract(input);
          span.set({
            read: res.results.length,
            errors: res.errors.length,
            result: {
              pages: res.results.slice(0, MAX_LISTED).map((r) => ({ url: short(r.url), title: short(r.title, 120), chars: (r.fullContent ?? r.excerpts.join("")).length })),
              ...(res.errors.length ? { failed: res.errors.slice(0, MAX_LISTED).map((e) => ({ url: short(e.url), error: e.errorType, status: e.httpStatus })) } : {}),
            },
          });
          if (res.errors.length > 0 && res.results.length === 0) span.status("error", res.errors[0].errorType);
          return res;
        },
      ),
    decide: (input) =>
      telemetry.span(
        { kind: "web", name: "decide", inTraceOnly: true, attrs: { questions: Object.keys(input.questions).length, action: { questions: Object.fromEntries(Object.entries(input.questions).slice(0, MAX_LISTED).map(([k, q]) => [k, { type: q.type, instructions: short(q.instructions, 400) }])) } } },
        async (span) => {
          const res = await web.decide(input);
          span.set({ citations: res.citations.length, result: { answers: res.answers, citations: res.citations.slice(0, MAX_LISTED).map((c) => short(c.url)) } });
          return res;
        },
      ),
  };
}
