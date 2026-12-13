/**
 * CATScan's wiring, in one place for main.ts: the tracer, its recorder, the per-trace summaries,
 * the gauges and the clean-up, plus the wrappers main.ts puts around the model, browser, web and
 * store adapters. With MONITOR=off nothing is wrapped and the runner gets the no-op telemetry.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import type { Engine } from "../adapters/engine/Engine";
import type { LlmAdapter } from "../adapters/llm/Llm";
import type { WebTools } from "../adapters/web/parallel";
import express from "express";
import { BUILTIN_PROVIDER_ID, type RoleAssignment } from "../model/providers";
import type { UserId } from "../model/accounts";
import type { Store } from "../model/store/Store";
import { NO_CHANNEL_TAP, type ChannelTap } from "../model/types";
import { storeResolver } from "./export/refs";
import { TraceRootExporter, tracerootConfig } from "./export/traceroot";
import { createMonitorRouter } from "./http/router";
import { LiveHub } from "./liveHub";
import { MetricBuffer } from "./metrics";
import { costUsd } from "./pricing";
import { Recorder } from "./recorder";
import { startRetention, type RetentionDays } from "./retention";
import { startSampler, type Gauge } from "./sampler";
import { Summarizer } from "./summary";
import { channelTap } from "./taps/events";
import { traceEngine } from "./taps/engine";
import { TracedLlm } from "./taps/llm";
import { instrumentStore } from "./taps/store";
import { traceWebTools } from "./taps/web";
import { NOOP_TELEMETRY, type Telemetry } from "./Telemetry";
import { Tracer, type PayloadMode } from "./tracer";

export interface MonitorConfig {
  mode: "on" | "off";
  payloads: PayloadMode;
  days: RetentionDays;
}

function days(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** MONITOR=on|off, MONITOR_PAYLOADS=full|summary|off, MONITOR_SPAN_DAYS, MONITOR_PAYLOAD_DAYS, MONITOR_METRIC_DAYS. */
export function monitorConfig(env: Record<string, string | undefined>): MonitorConfig {
  const payloads = env.MONITOR_PAYLOADS?.trim();
  return {
    mode: env.MONITOR?.trim().toLowerCase() === "off" ? "off" : "on",
    payloads: payloads === "summary" || payloads === "off" ? payloads : "full",
    days: {
      spans: days(env.MONITOR_SPAN_DAYS, 180),
      payloads: days(env.MONITOR_PAYLOAD_DAYS, 14),
      metrics: days(env.MONITOR_METRIC_DAYS, 30),
    },
  };
}

/** The commit the app runs, read once at start. */
export function readCodeVersion(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Until the settings page assigns models per role, the roles follow the env models main.ts
 * stamps on each trace: the planner model for the lead and everything but helpers and seek.
 */
export function rolesFromSettings(settings: Record<string, unknown>): RoleAssignment[] {
  const model = (key: string) => (typeof settings[key] === "string" ? (settings[key] as string) : null);
  const planner = model("plannerModel");
  if (!planner) return [];
  const of = (role: RoleAssignment["role"], m: string | null): RoleAssignment => ({ role, providerId: BUILTIN_PROVIDER_ID, model: m ?? planner, effort: null, maxTokens: null });
  return [of("orchestrator", planner), of("helper", model("helperModel")), of("seek", model("seekModel")), of("compose", planner), of("checker", planner), of("memory", planner)];
}

export interface MonitorOptions {
  env: Record<string, string | undefined>;
  store: Store;
  codeVersion: string;
  /** The model settings a trace runs with (model per role, the settings row), read at each trace start. */
  settings?: () => Record<string, unknown>;
  /** Extra gauges (free memory, queue lengths) sampled into per-minute points. */
  gauges?: Gauge[];
  /** The model per role, for the System screen (the settings page fills it in phase 6). */
  roles?: () => RoleAssignment[];
}

/** What the read API needs from the app once the runner exists. */
export interface MonitorRouterOptions {
  status: () => Promise<{ activeTaskId: string | null; queuedCount: number }>;
  screenshotDir: string | null;
  /** One member's monitor: their own store, screenshots and live feed. Absent: every user's (admins). */
  user?: { id: UserId; store: Store };
}

export interface Monitor {
  readonly mode: "on" | "off";
  readonly config: MonitorConfig;
  readonly telemetry: Telemetry;
  readonly channelTap: ChannelTap;
  /** Where spans also go, when TRACEROOT_API_KEY is set: the TraceRoot host. Null: nowhere else. */
  readonly traceroot: string | null;
  llm(inner: LlmAdapter): LlmAdapter;
  engine<E extends Engine>(inner: E): E;
  /** Times a user's store the way the main store is timed (in place). */
  store<S extends Store>(inner: S): S;
  web(inner: WebTools | null): WebTools | null;
  /** The read API and live feed, for /monitor/api on the private panel app only. */
  router(opts: MonitorRouterOptions): express.Router;
  /** Writes everything queued: spans, metrics and summaries still waiting. */
  flush(): Promise<void>;
  /** Stops the timers and flushes, at most 2 s. */
  stop(): Promise<void>;
}

export function createMonitor(opts: MonitorOptions): Monitor {
  const config = monitorConfig(opts.env);
  if (config.mode === "off") {
    return {
      mode: "off",
      config,
      telemetry: NOOP_TELEMETRY,
      channelTap: NO_CHANNEL_TAP,
      traceroot: null,
      llm: (inner) => inner,
      engine: (inner) => inner,
      store: (inner) => inner,
      web: (inner) => inner,
      router: () => {
        const off = express.Router();
        off.use((_req, res) => res.status(503).json({ error: "CATScan is off (MONITOR=off)" }));
        return off;
      },
      flush: async () => undefined,
      stop: async () => undefined,
    };
  }

  const { store } = opts;
  const metrics = new MetricBuffer();
  const hub = new LiveHub();
  const startedAt = Date.now();
  metrics.add("monitor.started", 1, 1);
  const recorder = new Recorder({ write: (batch) => store.telemetry.write(batch), metrics });
  const tracerootCfg = tracerootConfig(opts.env);
  const traceroot = tracerootCfg ? new TraceRootExporter({ config: tracerootCfg, metrics, resolve: storeResolver(store), payloads: config.payloads }) : null;
  const summarizer = new Summarizer({
    store,
    flush: () => recorder.flush(),
    onError: () => metrics.add("monitor.summary_errors", 1, 1),
    onSummary: (summary) => {
      hub.traceSummarized(summary);
      traceroot?.summarized(summary);
    },
  });
  const tracer = new Tracer({
    metrics,
    payloads: config.payloads,
    price: (model, tokens) => {
      const cost = costUsd(model, tokens);
      if (cost === null) metrics.add(`monitor.unpriced.${model}`, 1, 1);
      return cost;
    },
    stamp: () => {
      const settings = opts.settings?.() ?? {};
      const settingsHash = createHash("sha256").update(stableJson(settings)).digest("hex").slice(0, 12);
      return { codeVersion: opts.codeVersion, settingsHash, settings };
    },
    sink: (span, payload) => {
      recorder.push({ span, payload });
      summarizer.spanRecorded(span);
      hub.spanEnded(span);
      traceroot?.push(span, payload);
    },
    onStart: (span) => {
      hub.spanStarted(span);
      traceroot?.started(span);
    },
    onRootEnd: (traceId) => summarizer.rootEnded(traceId),
  });
  instrumentStore(store, tracer);
  const stopSampler = startSampler(metrics, [
    // The same reading the memory guard makes before it admits a helper's tab.
    { name: "memory.free_mb", read: () => Math.floor(os.freemem() / 2 ** 20) },
    { name: "monitor.queue", read: () => recorder.queued },
    ...(traceroot ? [{ name: "traceroot.queue", read: () => traceroot.queued }] : []),
    ...(opts.gauges ?? []),
  ]);
  const stopRetention = startRetention(store, config.days, metrics);

  const flush = async () => {
    await recorder.flush();
    await summarizer.flush();
    await recorder.flush();
    await traceroot?.flush();
  };
  return {
    mode: "on",
    config,
    telemetry: tracer,
    channelTap: channelTap(tracer),
    traceroot: tracerootCfg?.hostUrl ?? null,
    llm: (inner) => new TracedLlm(inner, tracer),
    engine: (inner) => traceEngine(inner, tracer),
    store: (inner) => instrumentStore(inner, tracer),
    web: (inner) => (inner ? traceWebTools(inner, tracer) : null),
    router: (routerOpts) =>
      createMonitorRouter({
        store: routerOpts.user ? instrumentStore(routerOpts.user.store, tracer) : store,
        hub: routerOpts.user ? hub.forUser(routerOpts.user.id) : hub,
        codeVersion: opts.codeVersion,
        startedAt,
        monitor: { mode: "on", payloads: config.payloads, payloadDays: config.days.payloads, spanDays: config.days.spans },
        screenshotDir: routerOpts.screenshotDir,
        status: routerOpts.status,
        roles: opts.roles ?? (() => rolesFromSettings(opts.settings?.() ?? {})),
        recorder: () => ({ queued: recorder.queued, dropped: recorder.dropped }),
      }),
    flush,
    stop: async () => {
      stopSampler();
      stopRetention();
      await Promise.race([flush(), new Promise((r) => setTimeout(r, 2_000).unref?.())]);
      await recorder.stop();
      await traceroot?.stop();
    },
  };
}
