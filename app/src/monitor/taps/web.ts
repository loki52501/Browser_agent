/** Parallel's tap: each search, page read and decision is a `web` span (counted, not priced). */
import type { WebTools } from "../../adapters/web/parallel";
import type { Telemetry } from "../Telemetry";
import { siteOf } from "./engine";

export function traceWebTools(web: WebTools, telemetry: Telemetry): WebTools {
  return {
    search: (input) =>
      telemetry.span(
        { kind: "web", name: "search", inTraceOnly: true, attrs: { queries: input.queries.length, mode: input.mode ?? null } },
        async (span) => {
          const res = await web.search(input);
          span.set({ results: res.results.length });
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
          attrs: { urls: input.urls.length, full: input.mode.kind === "full", fresh: input.fresh === true },
        },
        async (span) => {
          const res = await web.extract(input);
          span.set({ read: res.results.length, errors: res.errors.length });
          if (res.errors.length > 0 && res.results.length === 0) span.status("error", res.errors[0].errorType);
          return res;
        },
      ),
    decide: (input) =>
      telemetry.span(
        { kind: "web", name: "decide", inTraceOnly: true, attrs: { questions: Object.keys(input.questions).length } },
        async (span) => {
          const res = await web.decide(input);
          span.set({ citations: res.citations.length });
          return res;
        },
      ),
  };
}
