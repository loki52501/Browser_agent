import { httpApi } from "./http";
import { mockApi } from "./mock";
import type { Api } from "./types";

/**
 * Where the screens read from. "mock" is a seeded week of traces in the browser; "live" is the
 * app's /monitor/api and /settings/api. Build with VITE_DATA=live, or flip the default here once
 * the server side has landed.
 */
export const DATA_SOURCE: "mock" | "live" = import.meta.env.VITE_DATA === "live" ? "live" : "mock";

export const api: Api = DATA_SOURCE === "live" ? httpApi : mockApi;
