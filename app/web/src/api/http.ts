import { leaveIfSignedOut } from "./session";
import { ApiFailure, type Api } from "./types";

function qs(params: object): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
}

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiFailure("The app did not answer. Check that it is running on this port.", 0);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiFailure(`${url} did not answer with JSON (status ${res.status}). Is the monitoring API mounted on this app?`, res.status);
  }
  if (!res.ok) {
    leaveIfSignedOut(res, json);
    const err = json as { error?: string; field?: string } | null;
    throw new ApiFailure(err?.error ?? `${method} ${url} answered ${res.status}`, res.status, err?.field);
  }
  return json as T;
}

const m = "/monitor/api";
const s = "/settings/api";
const enc = encodeURIComponent;

export const httpApi: Api = {
  overview: (range) => call("GET", `${m}/overview${qs(range)}`),
  traces: (query) => call("GET", `${m}/traces${qs(query)}`),
  trace: (id) => call("GET", `${m}/traces/${enc(id)}`),
  span: (id) => call("GET", `${m}/spans/${enc(id)}`),
  models: (range) => call("GET", `${m}/models${qs(range)}`),
  tools: (range) => call("GET", `${m}/tools${qs(range)}`),
  scripts: (query) => call("GET", `${m}/scripts${qs(query)}`),
  script: (id) => call("GET", `${m}/scripts/${enc(id)}`),
  channels: (range) => call("GET", `${m}/channels${qs(range)}`),
  store: (range) => call("GET", `${m}/store${qs(range)}`),
  system: () => call("GET", `${m}/system`),
  security: {
    summary: (query) => call("GET", `${m}/security/summary${qs(query)}`),
    audit: (query) => call("GET", `${m}/security/audit${qs(query)}`),
    sessions: (user) => call("GET", `${m}/security/sessions${qs({ user })}`),
    revoke: async (id) => {
      await call("POST", `${m}/security/sessions/${enc(id)}/revoke`);
    },
  },
  settings: {
    get: () => call("GET", s),
    createProvider: (input) => call("POST", `${s}/providers`, input),
    updateProvider: (id, input) => call("PUT", `${s}/providers/${enc(id)}`, input),
    deleteProvider: async (id) => {
      await call("DELETE", `${s}/providers/${enc(id)}`);
    },
    testProvider: (id, model) => call("POST", `${s}/providers/${enc(id)}/test`, { model }),
    putRoles: (roles) => call("PUT", `${s}/roles`, roles),
    putLimits: (limits) => call("PUT", `${s}/limits`, limits),
    putTimeZone: (timeZone) => call("PUT", `${s}/timezone`, { timeZone }),
  },
};
