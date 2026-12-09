/**
 * The seeded mock world: a week of realistic traces built span by span, so every number on every
 * screen is a sum over real-looking spans and opens the traces behind it. Payloads are made on
 * demand (see payloads.ts) to keep the start fast.
 */
import type { AgentName, Channel, ScriptRow, SpanKind, SpanLayer, SpanRecord, SpanStatus, SpanTokens, TraceSummary } from "../types";
import { KIND_LAYER } from "../../lib/domain";
import { rng, type Rng } from "./rng";
import { SCRIPT_TEMPLATES, type ScriptTemplate } from "./scriptTemplates";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const MODELS = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
} as const;

/** Mock prices, USD per million tokens: input, output, cache read, cache write. */
export const MOCK_PRICES: Record<string, [number, number, number, number]> = {
  [MODELS.opus]: [5, 25, 0.5, 6.25],
  [MODELS.sonnet]: [3, 15, 0.3, 3.75],
  [MODELS.haiku]: [1, 5, 0.1, 1.25],
};

interface Version {
  code: string;
  settingsHash: string;
  /** Days before now when this version was deployed. */
  since: number;
  helperModel: string;
  scripts: boolean;
}

/** Three deploys in the week: helpers moved from Sonnet to Haiku, then run_script arrived. */
export const VERSIONS: Version[] = [
  { code: "3ad7d7d", settingsHash: "a41c9e", since: 7, helperModel: MODELS.sonnet, scripts: false },
  { code: "72afffc", settingsHash: "7be20d", since: 4.2, helperModel: MODELS.haiku, scripts: false },
  { code: "6b91e1d", settingsHash: "7be20d", since: 1.6, helperModel: MODELS.haiku, scripts: true },
];

type Step =
  | { t: "search" }
  | { t: "decide" }
  | { t: "read"; site: string }
  | { t: "observe"; site: string }
  | { t: "act"; site: string; rule: string; decision: "allowed" | "approval" | "refused"; open?: boolean }
  | { t: "helpers"; sites: string[] }
  | { t: "seek"; site: string }
  | { t: "script"; family: keyof typeof SCRIPT_TEMPLATES; variant?: number }
  | { t: "handoff"; site: string }
  | { t: "ask" }
  | { t: "recall" };

interface Goal {
  text: string;
  criteria: string[];
  channels: Channel[];
  weight: number;
  /** Turns of the lead, each a list of tool steps. `withScripts` is used once run_script exists. */
  plan(r: Rng): Step[][];
  withScripts?(r: Rng): Step[][];
}

const GOALS: Goal[] = [
  {
    text: "Which theater near Berkeley has the most back-row seats for Dune: Part Three on Friday at 7?",
    criteria: ["three theaters checked", "back-row seats counted", "showtime at or near 7 pm"],
    channels: ["phone", "telegram"],
    weight: 3,
    plan: () => [[{ t: "search" }], [{ t: "helpers", sites: ["fandango.com", "amctheatres.com", "cinemark.com"] }], [{ t: "observe", site: "fandango.com" }], [{ t: "act", site: "fandango.com", rule: "buy-tickets-link", decision: "allowed" }], [{ t: "observe", site: "fandango.com" }]],
    withScripts: () => [[{ t: "search" }], [{ t: "script", family: "showtimes" }]],
  },
  {
    text: "Book a table for two at Chez Panisse on Saturday at 7:30 pm",
    criteria: ["table for two held", "Saturday 7:30 pm or within 30 minutes", "confirmation number"],
    channels: ["telegram", "phone", "panel"],
    weight: 2,
    plan: () => [
      [{ t: "search" }],
      [{ t: "act", site: "opentable.com", rule: "plain-navigation", decision: "allowed", open: true }],
      [{ t: "act", site: "opentable.com", rule: "form-fill", decision: "allowed" }],
      [{ t: "observe", site: "opentable.com" }],
      [{ t: "act", site: "opentable.com", rule: "commitment", decision: "approval" }],
    ],
    withScripts: () => [[{ t: "search" }], [{ t: "script", family: "booking" }], [{ t: "act", site: "opentable.com", rule: "commitment", decision: "approval" }], [{ t: "observe", site: "opentable.com" }]],
  },
  {
    text: "What time does the Trader Joe's on University Ave close today?",
    criteria: ["closing time for today"],
    channels: ["phone", "telegram", "terminal"],
    weight: 4,
    plan: () => [[{ t: "search" }, { t: "recall" }]],
  },
  {
    text: "Compare round-trip fares SFO to JFK for Dec 20 to 27 on three sites",
    criteria: ["three sites compared", "cheapest fare with airline and stops"],
    channels: ["telegram", "panel"],
    weight: 3,
    plan: () => [[{ t: "search" }], [{ t: "read", site: "google.com" }], [{ t: "read", site: "kayak.com" }], [{ t: "act", site: "united.com", rule: "plain-navigation", decision: "allowed", open: true }], [{ t: "observe", site: "united.com" }], [{ t: "decide" }]],
    withScripts: (r) => [[{ t: "script", family: "fares", variant: r.chance(0.25) ? 1 : 0 }], [{ t: "observe", site: "kayak.com" }]],
  },
  {
    text: "Renew my books at the Berkeley Public Library",
    criteria: ["every book due this month renewed", "new due dates"],
    channels: ["telegram", "phone"],
    weight: 1,
    plan: () => [[{ t: "act", site: "berkeleypubliclibrary.org", rule: "plain-navigation", decision: "allowed", open: true }], [{ t: "handoff", site: "berkeleypubliclibrary.org" }], [{ t: "observe", site: "berkeleypubliclibrary.org" }], [{ t: "act", site: "berkeleypubliclibrary.org", rule: "account-change", decision: "approval" }]],
  },
  {
    text: "Find a plumber in Oakland who can come tomorrow morning for under $200",
    criteria: ["available tomorrow morning", "call-out under $200", "phone number"],
    channels: ["phone", "telegram"],
    weight: 2,
    plan: () => [[{ t: "search" }], [{ t: "helpers", sites: ["yelp.com", "thumbtack.com", "angi.com"] }], [{ t: "decide" }]],
  },
  {
    text: "Where is my UPS package 1Z84A… and when does it arrive?",
    criteria: ["current location", "delivery date"],
    channels: ["telegram", "phone"],
    weight: 2,
    plan: () => [[{ t: "act", site: "ups.com", rule: "plain-navigation", decision: "allowed", open: true }], [{ t: "observe", site: "ups.com" }], [{ t: "handoff", site: "ups.com" }], [{ t: "observe", site: "ups.com" }]],
  },
  {
    text: "Order the usual groceries from Safeway for delivery on Sunday",
    criteria: ["cart matches the usual list", "Sunday delivery slot", "total under $120"],
    channels: ["telegram", "panel"],
    weight: 1,
    plan: () => [[{ t: "recall" }], [{ t: "act", site: "safeway.com", rule: "plain-navigation", decision: "allowed", open: true }], [{ t: "seek", site: "safeway.com" }], [{ t: "act", site: "safeway.com", rule: "form-fill", decision: "allowed" }], [{ t: "observe", site: "safeway.com" }], [{ t: "act", site: "safeway.com", rule: "money", decision: "approval" }]],
  },
  {
    text: "Is the Golden Gate Bridge toll going up next year?",
    criteria: ["new toll and the date it starts"],
    channels: ["phone", "telegram", "terminal", "panel"],
    weight: 3,
    plan: () => [[{ t: "search" }], [{ t: "read", site: "goldengate.org" }]],
  },
  {
    text: "Find the cheapest PS5 Pro across Best Buy, Target and Walmart",
    criteria: ["price on all three stores", "in stock near 94704"],
    channels: ["telegram", "panel", "phone"],
    weight: 3,
    plan: () => [[{ t: "search" }], [{ t: "read", site: "bestbuy.com" }], [{ t: "read", site: "target.com" }], [{ t: "read", site: "walmart.com" }], [{ t: "observe", site: "target.com" }]],
    withScripts: () => [[{ t: "script", family: "prices" }]],
  },
  {
    text: "Move my 6 pm dentist appointment to next week",
    criteria: ["old appointment cancelled", "new slot next week, evening"],
    channels: ["phone", "telegram"],
    weight: 1,
    plan: () => [[{ t: "act", site: "zocdoc.com", rule: "plain-navigation", decision: "allowed", open: true }], [{ t: "seek", site: "zocdoc.com" }], [{ t: "ask" }], [{ t: "act", site: "zocdoc.com", rule: "account-change", decision: "approval" }]],
    withScripts: (r) => [[{ t: "script", family: "scroll", variant: r.chance(0.3) ? 1 : 0 }], [{ t: "ask" }], [{ t: "act", site: "zocdoc.com", rule: "account-change", decision: "approval" }]],
  },
  {
    text: "Are there BART delays on the Richmond line right now?",
    criteria: ["current delays or none"],
    channels: ["phone", "telegram", "terminal"],
    weight: 3,
    plan: () => [[{ t: "read", site: "bart.gov" }]],
  },
  {
    text: "Summarize today's Berkeleyside headlines",
    criteria: ["five headlines with one line each"],
    channels: ["telegram", "panel"],
    weight: 2,
    plan: () => [[{ t: "read", site: "berkeleyside.org" }], [{ t: "read", site: "berkeleyside.org" }]],
  },
  {
    text: "Find two Warriors tickets under $150 each for the Dec 18 game",
    criteria: ["two seats together", "under $150 each", "link to buy"],
    channels: ["telegram", "phone"],
    weight: 2,
    plan: () => [[{ t: "search" }], [{ t: "helpers", sites: ["ticketmaster.com", "stubhub.com", "seatgeek.com", "vividseats.com"] }], [{ t: "observe", site: "ticketmaster.com" }], [{ t: "read", site: "stubhub.com" }]],
    withScripts: (r) => [[{ t: "search" }], [{ t: "script", family: "tickets", variant: r.chance(0.35) ? 1 : 0 }], [{ t: "helpers", sites: ["ticketmaster.com", "vividseats.com"] }]],
  },
  {
    text: "Is the farmers market on Center Street open in the rain on Saturday?",
    criteria: ["open or closed in rain", "hours"],
    channels: ["phone", "telegram"],
    weight: 2,
    plan: () => [[{ t: "search" }], [{ t: "read", site: "ecologycenter.org" }]],
  },
];

const BRIEFS: Record<string, string> = {
  "fandango.com": "Count the back-row seats (rows K to M) for the 7 pm show",
  "amctheatres.com": "Open Dune: Part Three at AMC Bay Street and read the seat map for the 7 pm show",
  "cinemark.com": "Check Cinemark Emeryville's 7 pm seat map for free back-row seats",
  "yelp.com": "List plumbers in Oakland with a slot tomorrow morning and their call-out fee",
  "thumbtack.com": "Find Oakland plumbers who can come tomorrow before noon, with price",
  "angi.com": "Find Oakland plumbers available tomorrow morning and note the call-out fee",
  "ticketmaster.com": "Find two adjacent seats under $150 each for the Dec 18 Warriors game",
  "stubhub.com": "List pairs of seats under $150 each for Warriors on Dec 18",
  "seatgeek.com": "List pairs of seats under $150 each for Warriors on Dec 18",
  "vividseats.com": "List pairs of seats under $150 each for Warriors on Dec 18",
};

/** Sites that sometimes show a bot check to the browser. */
const BOT_CHECK_ODDS: Record<string, number> = { "ticketmaster.com": 0.45, "ups.com": 0.35, "united.com": 0.2, "kayak.com": 0.15, "safeway.com": 0.1 };

export interface MockScript {
  row: ScriptRow;
  template: ScriptTemplate;
}

export interface World {
  now: number;
  traces: TraceSummary[];
  spansByTrace: Map<string, SpanRecord[]>;
  spanById: Map<string, SpanRecord>;
  scripts: MockScript[];
  liveTraceId: string | null;
}

function uuid(r: Rng): string {
  const hex = () => Math.floor(r.next() * 0x10000).toString(16).padStart(4, "0");
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

function cost(model: string, t: SpanTokens): number {
  const p = MOCK_PRICES[model];
  if (!p) return 0;
  return (t.input * p[0] + t.output * p[1] + t.cacheRead * p[2] + t.cacheWrite * p[3]) / 1e6;
}

interface SpanInit {
  kind: SpanKind;
  name: string;
  parent: SpanRecord | null;
  start: number;
  dur: number;
  agent?: AgentName;
  status?: SpanStatus;
  error?: string | null;
  model?: string;
  tokens?: SpanTokens;
  site?: string | null;
  ref?: SpanRecord["ref"];
  attrs?: Record<string, unknown>;
  phase?: SpanRecord["phase"];
  hasPayload?: boolean;
}

/** Builds one trace's spans. Each method returns the time its work ended. */
class TraceBuilder {
  readonly spans: SpanRecord[] = [];
  private seq = 0;
  private toolSeq = 0;
  scripts: MockScript[] = [];

  constructor(
    readonly id: string,
    readonly r: Rng,
    readonly v: Version,
    readonly goal: Goal,
    readonly channel: Channel,
  ) {}

  span(i: SpanInit): SpanRecord {
    const s: SpanRecord = {
      spanId: `${this.id.slice(0, 8)}-${(this.seq++).toString(36).padStart(3, "0")}`,
      traceId: this.id,
      userId: null,
      parentSpanId: i.parent?.spanId ?? null,
      kind: i.kind,
      layer: KIND_LAYER[i.kind],
      name: i.name,
      agent: i.agent ?? i.parent?.agent ?? "lead",
      phase: i.phase ?? i.parent?.phase ?? "answer",
      status: i.status ?? "ok",
      error: i.error ?? null,
      startedAt: Math.round(i.start),
      durationMs: Math.max(1, Math.round(i.dur)),
      selfMs: 0,
      model: i.model ?? null,
      providerId: i.model ? "anthropic" : null,
      tokens: i.tokens ?? null,
      costUsd: i.model && i.tokens ? cost(i.model, i.tokens) : null,
      site: i.site ?? null,
      ref: i.ref ?? null,
      attrs: i.attrs ?? {},
      hasPayload: i.hasPayload ?? false,
    };
    this.spans.push(s);
    return s;
  }

  end(s: SpanRecord, at: number): number {
    s.durationMs = Math.max(1, Math.round(at - s.startedAt));
    return at;
  }

  toolRef(): SpanRecord["ref"] {
    return { table: "tool_calls", id: `${this.id.slice(0, 6)}-t${++this.toolSeq}` };
  }

  llm(parent: SpanRecord, start: number, purpose: string, model: string, opts: { turn?: number; agent?: AgentName; phase?: SpanRecord["phase"]; small?: boolean } = {}): number {
    const r = this.r;
    const turn = opts.turn ?? 1;
    const small = opts.small ?? false;
    const lead = purpose === "loop";
    const tokens: SpanTokens = {
      input: r.around(small ? 900 : lead ? 2400 : 1600, 0.5),
      output: r.around(small ? 160 : lead ? 420 : 260, 0.5),
      cacheRead: small ? r.around(400) : lead ? Math.round(5200 + turn * r.around(3100, 0.3)) : r.around(2800 + turn * 900),
      cacheWrite: r.around(small ? 200 : lead ? 1600 : 700, 0.6),
    };
    if (r.chance(0.04)) tokens.cacheRead = 0;
    const perOut = model === MODELS.opus ? 9 : model === MODELS.sonnet ? 6 : 3.2;
    const dur = r.around(model === MODELS.opus ? 1300 : 550, 0.35) + tokens.output * perOut + tokens.input * 0.04;
    const failed = r.chance(0.008);
    const stop = failed ? "error" : lead || purpose === "helper.turn" || purpose === "seek.move" ? (r.chance(0.82) ? "tool_use" : "end_turn") : r.chance(0.03) ? "max_tokens" : "end_turn";
    this.span({
      kind: "llm",
      name: purpose,
      parent,
      start,
      dur,
      agent: opts.agent,
      phase: opts.phase,
      model,
      tokens,
      status: failed ? "error" : "ok",
      error: failed ? "529 overloaded_error: Overloaded (retried)" : null,
      ref: lead || purpose === "completion_check" ? { table: "llm_calls", id: `${this.id.slice(0, 6)}-l${this.seq}` } : null,
      hasPayload: true,
      attrs: {
        purpose,
        stopReason: stop,
        effort: lead ? "high" : null,
        turn: lead ? turn : undefined,
        promptChars: { system: lead ? 14_210 : 4_380, tools: lead ? 9_870 : 2_140, messages: tokens.input * 3 + tokens.cacheRead * 3 },
        images: purpose === "helper.turn" || purpose === "seek.move" ? 1 : lead && r.chance(0.3) ? 1 : 0,
      },
    });
    return start + dur;
  }

  gate(parent: SpanRecord, start: number, site: string, rule: string, decision: "allowed" | "approval" | "refused"): number {
    const dur = this.r.around(decision === "allowed" ? 60 : 140);
    this.span({
      kind: "gate",
      name: rule,
      parent,
      start,
      dur,
      site,
      status: decision === "refused" ? "blocked" : "ok",
      attrs: { rule, decision, level: decision === "approval" ? (rule === "money" ? "full" : "one-tap") : null, probeMs: Math.round(dur * 0.7) },
    });
    return start + dur;
  }

  engine(parent: SpanRecord, start: number, name: string, site: string, median: number, extra: Record<string, unknown> = {}): number {
    const dur = this.r.around(median);
    this.span({ kind: "engine", name, parent, start, dur, site, attrs: extra });
    return start + dur;
  }

  web(parent: SpanRecord, start: number, name: "search" | "extract" | "decide", median: number, site: string | null, status: SpanStatus = "ok"): number {
    const dur = this.r.around(median, 0.35);
    this.span({ kind: "web", name, parent, start, dur, site, status, attrs: name === "extract" ? { needsBrowser: status !== "ok" } : {} });
    return start + dur;
  }

  wait(parent: SpanRecord, start: number, name: "approval" | "hand_off" | "question", site: string | null): number {
    const r = this.r;
    const dur = name === "approval" ? r.around(48_000, 0.8) : name === "hand_off" ? r.around(95_000, 0.6) : r.around(30_000, 0.7);
    const outcome = name === "approval" ? (r.chance(0.86) ? "approved" : r.chance(0.6) ? "denied" : "expired") : name === "hand_off" ? (r.chance(0.9) ? "resumed" : "cancelled") : "answered";
    this.span({ kind: "wait", name, parent, start, dur, agent: "lead", site, status: outcome === "approved" || outcome === "resumed" || outcome === "answered" ? "ok" : "cancelled", ref: name === "approval" ? { table: "approvals", id: `ap-${this.seq}` } : name === "hand_off" ? { table: "handoffs", id: `ho-${this.seq}` } : null, attrs: { outcome, channel: this.channel } });
    return start + dur;
  }

  /** One tool call of the lead or a helper, with its children. */
  tool(parent: SpanRecord, start: number, step: Step, agent: AgentName, turn: number): { end: number; status: SpanStatus; span: SpanRecord } {
    const r = this.r;
    const helper = agent !== "lead";
    const name = step.t === "search" ? "web_search" : step.t === "decide" ? "web_decide" : step.t === "read" ? "read_page" : step.t === "helpers" ? "run_helpers" : step.t === "script" ? "run_script" : step.t === "handoff" ? "hand_off" : step.t === "ask" ? "ask_user" : step.t;
    const site = "site" in step ? step.site : null;
    const t = this.span({ kind: "tool", name, parent, start, dur: 1, agent, site, ref: helper ? null : this.toolRef(), hasPayload: helper, attrs: { turn } });
    let at = start + r.around(25);
    let status: SpanStatus = "ok";
    switch (step.t) {
      case "search":
        at = this.web(t, at, "search", 1900, null);
        break;
      case "decide":
        at = this.web(t, at, "decide", 3600, null);
        break;
      case "recall":
        at += r.around(80);
        t.attrs.hits = r.int(0, 4);
        break;
      case "read": {
        const bad = r.chance(0.07);
        at = this.web(t, at, "extract", 2900, step.site, bad ? "error" : "ok");
        if (bad) {
          status = "error";
          t.error = "needs_browser: page came back under 300 characters";
        }
        break;
      }
      case "observe": {
        at = this.engine(t, at, "snapshot", step.site, 750);
        if (r.chance(0.5)) at = this.engine(t, at, "screenshot", step.site, 420);
        t.attrs.screenshot = true;
        if (r.chance(BOT_CHECK_ODDS[step.site] ?? 0)) {
          t.attrs.botCheck = true;
          status = "blocked";
          t.error = "verification gate: 'Verify you are human'";
        }
        break;
      }
      case "act": {
        at = this.gate(t, at, step.site, step.rule, step.decision);
        if (step.decision === "refused") {
          status = "blocked";
          t.error = `gate refused (${step.rule})`;
          break;
        }
        if (step.decision === "approval") {
          at = this.wait(t, at, "approval", step.site);
          const w = this.spans[this.spans.length - 1]!;
          if (w.status !== "ok") {
            status = "cancelled";
            t.error = `approval ${String(w.attrs.outcome)}`;
            break;
          }
        }
        at = this.engine(t, at, step.open ? "open" : "act", step.site, step.open ? 2100 : 1500);
        t.attrs.screenshot = true;
        if (step.open && r.chance(BOT_CHECK_ODDS[step.site] ?? 0)) t.attrs.botCheck = true;
        break;
      }
      case "seek": {
        const moves = r.int(2, 8);
        const found = r.chance(0.78);
        for (let m = 1; m <= moves; m++) {
          const mv = this.span({ kind: "seek.move", name: `move ${m}`, parent: t, start: at, dur: 1, agent, site: step.site, attrs: { move: m } });
          let e = this.llm(mv, at + 5, "seek.move", MODELS.haiku, { agent, small: true });
          e = this.engine(mv, e, m === 1 ? "snapshot" : "scroll", step.site, 380);
          at = this.end(mv, e + 10);
        }
        t.attrs.found = found;
        t.attrs.moves = moves;
        break;
      }
      case "helpers":
        at = this.helpers(t, at, step.sites);
        break;
      case "script":
        at = this.script(t, at, step);
        status = t.status;
        break;
      case "handoff":
        at = this.wait(t, at, "hand_off", step.site);
        break;
      case "ask":
        at = this.wait(t, at, "question", null);
        break;
    }
    t.status = t.status === "ok" ? status : t.status;
    this.end(t, at + r.around(30));
    return { end: t.startedAt + t.durationMs, status: t.status, span: t };
  }

  helpers(parent: SpanRecord, start: number, sites: string[]): number {
    const r = this.r;
    let last = start;
    sites.forEach((site, i) => {
      const agent = `helper-${i + 1}` as AgentName;
      const memoryWait = r.chance(0.12) ? r.around(6000) : 0;
      const h = this.span({ kind: "helper", name: `helper ${i + 1}`, parent, start: start + i * r.around(120), dur: 1, agent, site, attrs: { brief: BRIEFS[site] ?? `Read ${site}`, startUrl: `https://www.${site}/`, memoryWaitMs: memoryWait } });
      let at = h.startedAt + memoryWait;
      const roll = r.next();
      const outcome = roll < 0.68 ? "done" : roll < 0.8 ? "blocked" : roll < 0.89 ? "timeout" : roll < 0.95 ? "failed" : "cancelled";
      const memoryStop = outcome === "blocked" && r.chance(0.3);
      const turns = memoryStop ? 0 : outcome === "timeout" ? r.int(10, 16) : r.int(3, 9);
      for (let k = 1; k <= turns; k++) {
        at = this.llm(h, at, "helper.turn", this.v.helperModel, { agent, turn: k });
        const roll2 = r.next();
        const step: Step =
          k === 1
            ? { t: "act", site, rule: "plain-navigation", decision: "allowed", open: true }
            : roll2 < 0.45
              ? { t: "observe", site }
              : roll2 < 0.75
                ? { t: "act", site, rule: r.chance(0.8) ? "buy-tickets-link" : "cookie-banner", decision: "allowed" }
                : { t: "read", site };
        const res = this.tool(h, at, k === turns && outcome === "blocked" ? { t: "act", site, rule: "helper-send", decision: "refused" } : step, agent, k);
        at = res.end;
      }
      h.status = outcome === "done" ? "ok" : outcome === "failed" ? "error" : outcome === "cancelled" ? "cancelled" : outcome === "timeout" ? "timeout" : "blocked";
      h.error = outcome === "done" ? null : memoryStop ? "free memory under the guard's floor" : outcome === "timeout" ? "helper budget of 180 s used" : outcome === "failed" ? "page crashed" : outcome === "blocked" ? "gate refused a send for a helper" : "stopped by the lead";
      h.attrs = { ...h.attrs, status: outcome, turns, urls: r.int(1, 4), reason: memoryStop ? "memory" : undefined };
      last = Math.max(last, this.end(h, at + r.around(40)));
    });
    parent.attrs.helpers = sites.length;
    return last + r.around(60);
  }

  script(parent: SpanRecord, start: number, step: Extract<Step, { t: "script" }>): number {
    const r = this.r;
    const family = SCRIPT_TEMPLATES[step.family]!;
    const tpl = family[Math.min(step.variant ?? 0, family.length - 1)]!;
    // The script span sits in the tool call's place: run_script is the tool, script its body.
    parent.kind = "script";
    parent.layer = KIND_LAYER.script;
    let at = start + r.around(40);
    let group: number | undefined;
    let groupStart = at;
    const used: Record<string, number> = {};
    let calls = 0;
    for (const c of tpl.calls) {
      calls++;
      used[c.name] = (used[c.name] ?? 0) + 1;
      // Calls in the same `parallel` group start together; the next call waits for all of them.
      const joins = c.group !== undefined && c.group === group;
      if (!joins) {
        groupStart = at;
        group = c.group;
      }
      const s = this.span({ kind: "tool", name: c.name, parent, start: groupStart + (c.group !== undefined ? r.around(15) : 0), dur: 1, site: c.site ?? null, ref: this.toolRef(), status: c.status ?? "ok", attrs: { primitive: true, parallel: c.group !== undefined } });
      let e = s.startedAt + r.around(10);
      if (c.gate) e = this.gate(s, e, c.site ?? "", c.gate.rule, c.gate.decision);
      if (c.status !== "blocked") {
        if (c.name === "search") e = this.web(s, e, "search", c.medianMs, null);
        else if (c.name === "decide") e = this.web(s, e, "decide", c.medianMs, null);
        else if (c.name === "read") e = this.web(s, e, "extract", c.medianMs, c.site ?? null, c.status ?? "ok");
        else if (c.name === "open" || c.name === "act") e = this.engine(s, e, c.name, c.site ?? "", c.medianMs);
        else if (c.name === "observe") e = this.engine(s, e, "snapshot", c.site ?? "", c.medianMs);
        else e += r.around(c.medianMs);
      }
      if (c.status === "error") s.error = "needs_browser: bot-check page";
      if (c.status === "blocked") s.error = c.gate?.decision === "approval" ? "needs approval: the script stops here" : `gate refused (${c.gate?.rule})`;
      const sEnd = this.end(s, e + r.around(15));
      at = joins ? Math.max(at, sEnd) : sEnd;
    }
    if (tpl.outcome === "timeout") at = Math.max(at, start + 90_000);
    const end = at + r.around(60);
    const outcome = tpl.outcome;
    parent.status = outcome === "ok" ? "ok" : outcome === "timeout" ? "timeout" : outcome === "error" ? "error" : "blocked";
    parent.error = outcome === "ok" ? null : `script stopped: ${outcome}`;
    const usedMs = end - start;
    parent.attrs = {
      ...parent.attrs,
      purpose: tpl.purpose,
      code: tpl.code,
      lines: tpl.code.split("\n").length,
      chars: tpl.code.length,
      outcome,
      calls,
      primitives: used,
      returned: tpl.returned,
      limits: { wallMs: 90_000, maxCalls: 40, usedMs, usedCalls: calls },
    };
    this.scripts.push({
      template: tpl,
      row: {
        spanId: parent.spanId,
        traceId: this.id,
        toolCallId: parent.ref?.id ?? null,
        request: this.goal.text,
        purpose: tpl.purpose,
        code: tpl.code,
        lines: tpl.code.split("\n").length,
        outcome,
        durationMs: usedMs,
        calls,
        primitives: used,
        startedAt: start,
      },
    });
    return end;
  }
}

/** Duration minus the union of its children's intervals, clipped to the span. */
function computeSelf(spans: SpanRecord[]): void {
  const kids = new Map<string, SpanRecord[]>();
  for (const s of spans) if (s.parentSpanId) (kids.get(s.parentSpanId) ?? kids.set(s.parentSpanId, []).get(s.parentSpanId)!).push(s);
  for (const s of spans) {
    const a = s.startedAt;
    const b = s.startedAt + s.durationMs;
    const iv = (kids.get(s.spanId) ?? []).map((c) => [Math.max(a, c.startedAt), Math.min(b, c.startedAt + c.durationMs)] as const).filter(([x, y]) => y > x).sort((p, q) => p[0] - q[0]);
    let covered = 0;
    let curS = -1;
    let curE = -1;
    for (const [x, y] of iv) {
      if (x > curE) {
        covered += curE - curS;
        curS = x;
        curE = y;
      } else curE = Math.max(curE, y);
    }
    covered += curE - curS;
    s.selfMs = Math.max(0, s.durationMs - covered);
  }
}

function summarize(b: TraceBuilder, t0: number, extras: { queueMs: number; firstUpdateAt: number | null; answerAt: number | null; lastDelivery: number; status: string; channel: Channel | null; taskId: string | null }): TraceSummary {
  const layerMs: Record<SpanLayer, number> = { channel: 0, ai: 0, tools: 0, store: 0, owner: 0, runner: 0 };
  const tokens: SpanTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let costUsd = 0;
  let after = 0;
  const count = (f: (s: SpanRecord) => boolean) => b.spans.filter(f).length;
  for (const s of b.spans) {
    layerMs[s.layer] += s.selfMs;
    const st = typeof s.attrs.storeMs === "number" ? s.attrs.storeMs : 0;
    layerMs.store += st;
    layerMs[s.layer] -= st;
    if (s.tokens) {
      tokens.input += s.tokens.input;
      tokens.output += s.tokens.output;
      tokens.cacheRead += s.tokens.cacheRead;
      tokens.cacheWrite += s.tokens.cacheWrite;
    }
    if (s.costUsd) {
      costUsd += s.costUsd;
      if (s.phase === "after_answer") after += s.costUsd;
    }
  }
  const workMs = Object.values(layerMs).reduce((x, y) => x + y, 0);
  return {
    traceId: b.id,
    userId: null,
    taskId: extras.taskId,
    channel: extras.channel,
    goal: b.goal.text,
    status: extras.status,
    startedAt: t0,
    endedAt: extras.status === "running" ? null : extras.lastDelivery,
    wallMs: extras.lastDelivery - t0,
    workMs,
    queueMs: extras.queueMs,
    firstUpdateMs: extras.firstUpdateAt === null ? null : extras.firstUpdateAt - t0,
    answerMs: extras.answerAt === null ? null : extras.answerAt - t0,
    ownerWaitMs: b.spans.filter((s) => s.kind === "wait").reduce((x, s) => x + s.durationMs, 0),
    layerMs,
    llmCalls: count((s) => s.kind === "llm"),
    toolCalls: count((s) => s.kind === "tool" || s.kind === "script"),
    toolErrors: count((s) => (s.kind === "tool" || s.kind === "script") && s.status === "error"),
    tokens,
    costUsd,
    afterAnswerCostUsd: after,
    turns: count((s) => s.kind === "turn"),
    helpers: count((s) => s.kind === "helper"),
    scripts: count((s) => s.kind === "script"),
    gateBlocks: count((s) => s.kind === "gate" && s.attrs.decision === "refused"),
    approvals: count((s) => s.kind === "wait" && s.name === "approval"),
    handoffs: count((s) => s.kind === "wait" && s.name === "hand_off"),
    codeVersion: b.v.code,
    settingsHash: b.v.settingsHash,
    settings: { orchestrator: MODELS.opus, helper: b.v.helperModel, seek: MODELS.haiku, compose: MODELS.haiku, checker: MODELS.haiku, memory: MODELS.haiku },
  };
}

function pickGoal(r: Rng): Goal {
  const total = GOALS.reduce((x, g) => x + g.weight, 0);
  let roll = r.next() * total;
  for (const g of GOALS) if ((roll -= g.weight) < 0) return g;
  return GOALS[0]!;
}

function versionAt(t: number, now: number): Version {
  let v = VERSIONS[0]!;
  for (const x of VERSIONS) if (t >= now - x.since * DAY) v = x;
  return v;
}

/** One owner request that became a task, end to end. */
function buildTask(r: Rng, t0: number, now: number, opts: { live?: boolean; goal?: Goal } = {}): { summary: TraceSummary; spans: SpanRecord[]; scripts: MockScript[] } {
  const v = versionAt(t0, now);
  const goal = opts.goal ?? pickGoal(r);
  const channel = r.pick(goal.channels);
  const id = uuid(r);
  const b = new TraceBuilder(id, r, v, goal, channel);
  const root = b.span({ kind: "task", name: "task", parent: null, start: t0, dur: 1, agent: "lead" });
  const queued = r.chance(0.12);
  const inSpan = b.span({ kind: "channel.in", name: channel, parent: root, start: t0, dur: r.around(45), agent: "system", ref: { table: "messages", id: `m-${id.slice(0, 6)}` }, attrs: { channel, routing: queued ? "queued_task" : "started_task", chars: goal.text.length } });
  let at = inSpan.startedAt + inSpan.durationMs;
  if (channel === "phone") {
    b.span({ kind: "channel.edge", name: "vapi tool call", parent: root, start: t0 - r.around(900), dur: r.around(700), agent: "system", attrs: { channel, type: "tool-calls" } });
  }
  const queueMs = queued ? r.around(38_000, 0.6) : 0;
  at += queueMs;
  at = b.llm(root, at, "scope", MODELS.opus, { small: true });

  const plan = v.scripts && goal.withScripts ? goal.withScripts(r) : goal.plan(r);
  let firstUpdateAt: number | null = null;
  let status = "done";
  let turnNo = 0;
  const failAt = r.chance(0.07) ? r.int(1, plan.length) : -1;
  const cancelled = r.chance(0.03);
  for (const tools of plan) {
    turnNo++;
    const turn = b.span({ kind: "turn", name: `turn ${turnNo}`, parent: root, start: at, dur: 1, agent: "lead", attrs: { turn: turnNo, storeCalls: r.int(4, 11) } });
    let e = b.llm(turn, at + r.around(30), "loop", MODELS.opus, { turn: turnNo });
    let last: SpanRecord | null = null;
    for (const step of tools) {
      const res = b.tool(turn, e + r.around(20), step, "lead", turnNo);
      e = res.end;
      last = res.span;
      if (res.status === "cancelled") status = "failed";
    }
    if (turnNo === failAt && last) {
      last.status = "error";
      last.error = last.error ?? "Timed out waiting for the page to settle (30 s)";
      status = "failed";
    }
    at = b.end(turn, e + r.around(60));
    if (turnNo === 1 && plan.length > 1 && (channel === "phone" || channel === "telegram")) {
      // the "working on it" message
      const sm = b.span({ kind: "tool", name: "send_message", parent: root, start: at, dur: 1, agent: "lead", ref: b.toolRef() });
      const out = b.span({ kind: "channel.out", name: channel, parent: sm, start: at + 15, dur: r.around(320), agent: "system", ref: { table: "outbox", id: `o-${b.spans.length}` }, attrs: { channel, kind: "progress", attempt: 1, queueWaitMs: r.around(40) } });
      firstUpdateAt = out.startedAt;
      at = b.end(sm, out.startedAt + out.durationMs + 10);
    }
    if (status === "failed" || (cancelled && turnNo === Math.ceil(plan.length / 2))) break;
  }
  if (cancelled && status !== "failed") status = "cancelled";
  // the finish turn
  turnNo++;
  const fin = b.span({ kind: "turn", name: `turn ${turnNo}`, parent: root, start: at, dur: 1, agent: "lead", attrs: { turn: turnNo, storeCalls: r.int(6, 14) } });
  let e = b.llm(fin, at + 20, "loop", MODELS.opus, { turn: turnNo });
  if (status === "done") {
    const f = b.span({ kind: "tool", name: "finish", parent: fin, start: e + 10, dur: 1, agent: "lead", ref: b.toolRef() });
    let fe = b.llm(f, e + 25, "completion_check", MODELS.haiku);
    const passed = r.chance(0.9);
    f.attrs.verdict = passed ? "accepted" : "rejected: criterion 2 has no evidence";
    if (!passed) {
      fe = b.llm(f, fe + 30, "completion_check", MODELS.haiku);
      f.attrs.verdict = "accepted on second try";
    }
    e = b.end(f, fe + 20);
    if (channel === "phone") {
      const c = b.span({ kind: "tool", name: "compose", parent: fin, start: e + 10, dur: 1, agent: "lead", ref: b.toolRef() });
      let ce = b.llm(c, e + 20, "compose.entities", MODELS.haiku, { small: true });
      ce = b.llm(c, ce + 10, "compose.write", MODELS.haiku);
      ce = b.llm(c, ce + 10, "compose.check", MODELS.haiku, { small: true });
      e = b.end(c, ce + 15);
    }
  }
  at = b.end(fin, e + r.around(40));
  // deliveries
  const answerAt = status === "cancelled" ? null : at + r.around(60);
  let lastDelivery = at + 80;
  const outs: Channel[] = channel === "phone" ? ["phone", "telegram"] : [channel];
  const callAnswer = channel === "phone" ? (r.chance(0.55) ? "live" : r.chance(0.8) ? "callback" : "voicemail") : null;
  for (const ch of outs) {
    let st = (answerAt ?? at) + (ch === "phone" && callAnswer !== "live" ? r.around(9000) : r.around(80));
    const fails = ch === "telegram" && r.chance(0.06);
    for (let attempt = 1; attempt <= (fails ? 2 : 1); attempt++) {
      const failed = fails && attempt === 1;
      const d = r.around(ch === "phone" ? 900 : 300);
      b.span({ kind: "channel.out", name: ch, parent: root, start: st, dur: d, agent: "system", status: failed ? "error" : "ok", error: failed ? "ETIMEDOUT api.telegram.org" : null, ref: { table: "outbox", id: `o-${b.spans.length}` }, attrs: { channel: ch, kind: status === "cancelled" ? "cancelled" : "answer", attempt, queueWaitMs: r.around(attempt > 1 ? 5000 : 50), answer: ch === "phone" ? callAnswer : undefined } });
      lastDelivery = Math.max(lastDelivery, st + d);
      st += d + (failed ? r.around(5000) : 0);
    }
  }
  if (channel === "phone") {
    b.span({ kind: "call", name: callAnswer === "live" ? "call (answered live)" : `call-back (${callAnswer})`, parent: root, start: t0 - r.around(4000), dur: (callAnswer === "live" ? lastDelivery : (answerAt ?? at) + 2000) - t0 + 4000, agent: "system", ref: { table: "calls", id: `c-${id.slice(0, 6)}` }, attrs: { channel, answer: callAnswer } });
  }
  // after the answer: memory calls, costed apart
  let after = lastDelivery + r.around(200);
  after = b.llm(root, after, "episode.task", MODELS.haiku, { phase: "after_answer" });
  if (r.chance(0.6)) after = b.llm(root, after + 20, "learning", MODELS.haiku, { phase: "after_answer" });
  b.end(root, after + 30);

  if (firstUpdateAt === null) firstUpdateAt = answerAt;
  computeSelf(b.spans);
  for (const s of b.spans) {
    // A phone call spans the whole request; only the coordinator's own work counts as channel time.
    if (s.kind === "call") s.selfMs = r.around(350);
    // Most of the runner's glue between calls is store reads and writes (counted, not spans).
    if (s.kind === "turn" || (s.kind === "tool" && s.agent === "lead")) s.attrs.storeMs = Math.round(s.selfMs * 0.55);
  }
  let start = t0;
  if (opts.live) {
    // A task still running, about 60 % done. Only finished spans are stored; the rest arrive
    // live. Times shift so the cut is now.
    const cut = t0 + 0.6 * (root.startedAt + root.durationMs - t0);
    const shift = now - cut;
    const done = b.spans.filter((s) => s.startedAt + s.durationMs <= cut);
    for (const s of done) s.startedAt = Math.round(s.startedAt + shift);
    b.spans.splice(0, b.spans.length, ...done);
    start = t0 + shift;
    status = "running";
  }
  const summary = summarize(b, start, { queueMs, firstUpdateAt: opts.live ? null : firstUpdateAt, answerAt: opts.live ? null : answerAt, lastDelivery: opts.live ? now : lastDelivery, status, channel, taskId: id });
  return { summary, spans: b.spans, scripts: opts.live ? [] : b.scripts };
}

/** A message that started no task: one span. */
function buildMessageOnly(r: Rng, t0: number, now: number): { summary: TraceSummary; spans: SpanRecord[] } {
  const v = versionAt(t0, now);
  const channel = r.pick<Channel>(["telegram", "telegram", "phone", "panel"]);
  const kind = r.pick(["replied", "replied", "rejected_secret", "cancelled", "replayed_skill"] as const);
  const goal: Goal = {
    text: kind === "rejected_secret" ? "(message looked like a passcode: 6 characters, not stored)" : kind === "cancelled" ? "stop" : kind === "replayed_skill" ? "do the PS5 check again" : r.pick(["thanks!", "what are you working on?", "ok"]),
    criteria: [],
    channels: [channel],
    weight: 0,
    plan: () => [],
  };
  const id = uuid(r);
  const b = new TraceBuilder(id, r, v, goal, channel);
  const s = b.span({ kind: "channel.in", name: channel, parent: null, start: t0, dur: r.around(60), agent: "system", status: kind === "rejected_secret" ? "blocked" : "ok", ref: kind === "rejected_secret" ? null : { table: "messages", id: `m-${id.slice(0, 6)}` }, attrs: { channel, routing: kind, chars: kind === "rejected_secret" ? 6 : goal.text.length } });
  computeSelf(b.spans);
  const sum = summarize(b, t0, { queueMs: 0, firstUpdateAt: null, answerAt: null, lastDelivery: s.startedAt + s.durationMs, status: kind === "rejected_secret" ? "rejected" : kind === "cancelled" ? "cancelled" : "replied", channel, taskId: null });
  return { summary: sum, spans: b.spans };
}

export function buildWorld(now = Date.now(), seed = 20261208): World {
  const r = rng(seed);
  const traces: TraceSummary[] = [];
  const spansByTrace = new Map<string, SpanRecord[]>();
  const scripts: MockScript[] = [];
  const add = (summary: TraceSummary, spans: SpanRecord[]) => {
    traces.push(summary);
    spansByTrace.set(summary.traceId, spans);
  };
  // Requests over the week, denser lately and in waking hours.
  let t = now - 7 * DAY;
  while (t < now - 4 * 60_000) {
    const hour = new Date(t).getHours();
    const awake = hour >= 7 && hour <= 22;
    const recent = t > now - 1.6 * DAY;
    t += r.around((awake ? 55 : 190) * 60_000 * (recent ? 0.55 : 1), 0.7);
    if (t >= now - 4 * 60_000) break;
    if (r.chance(0.08)) {
      const m = buildMessageOnly(r, t, now);
      add(m.summary, m.spans);
      continue;
    }
    const task = buildTask(r, t, now);
    if (task.summary.endedAt! > now - 60_000) continue;
    add(task.summary, task.spans);
    scripts.push(...task.scripts);
  }
  // One task running now, started 70 seconds ago.
  const live = buildTask(r, now - 60_000, now, { live: true, goal: GOALS[13] });
  add(live.summary, live.spans);
  traces.sort((a, b) => b.startedAt - a.startedAt);
  const spanById = new Map<string, SpanRecord>();
  for (const list of spansByTrace.values()) for (const s of list) spanById.set(s.spanId, s);
  return { now, traces, spansByTrace, spanById, scripts, liveTraceId: live.summary.traceId };
}
