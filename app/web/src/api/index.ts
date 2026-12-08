import { httpApi } from "./http";
import { mockApi } from "./mock";
import type { Api } from "./types";

/**
 * Where the screens read from. "live" (the default) is the app's /monitor/api and /settings/api;
 * "mock" is a seeded week of traces in the browser, for working on the screens without the app:
 * build or run Vite with VITE_DATA=mock.
 */
export const DATA_SOURCE: "mock" | "live" = import.meta.env.VITE_DATA === "mock" ? "mock" : "live";

export const api: Api = DATA_SOURCE === "live" ? httpApi : mockApi;
