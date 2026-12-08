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
import type { Store } from "../model/store/Store";
import { NO_CHANNEL_TAP, type ChannelTap } from "../model/types";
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

export interface MonitorOptions {
  env: Record<string, string | undefined>;
  store: Store;
  codeVersion: string;
  /** The model settings a trace runs with (model per role, the settings row), read at each trace start. */
  settings?: () => Record<string, unknown>;
  /** Extra gauges (free memory, queue lengths) sampled into per-minute points. */
  gauges?: Gauge[];
}

export interface Monitor {
  readonly mode: "on" | "off";
  readonly config: MonitorConfig;
  readonly telemetry: Telemetry;
  readonly channelTap: ChannelTap;
  llm(inner: LlmAdapter): LlmAdapter;
  engine<E extends Engine>(inner: E): E;
  web(inner: WebTools | null): WebTools | null;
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
      llm: (inner) => inner,
      engine: (inner) => inner,
      web: (inner) => inner,
      flush: async () => undefined,
      stop: async () => undefined,
    };
  }

  const { store } = opts;
  const metrics = new MetricBuffer();
  const recorder = new Recorder({ write: (batch) => store.telemetry.write(batch), metrics });
  const summarizer = new Summarizer({
    store,
    flush: () => recorder.flush(),
    onError: () => metrics.add("monitor.summary_errors", 1, 1),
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
    },
    onRootEnd: (traceId) => summarizer.rootEnded(traceId),
  });
  instrumentStore(store, tracer);
  const stopSampler = startSampler(metrics, [
    // The same reading the memory guard makes before it admits a helper's tab.
    { name: "memory.free_mb", read: () => Math.floor(os.freemem() / 2 ** 20) },
    { name: "monitor.queue", read: () => recorder.queued },
    ...(opts.gauges ?? []),
  ]);
  const stopRetention = startRetention(store, config.days, metrics);

  const flush = async () => {
    await recorder.flush();
    await summarizer.flush();
    await recorder.flush();
  };
  return {
    mode: "on",
    config,
    telemetry: tracer,
    channelTap: channelTap(tracer),
    llm: (inner) => new TracedLlm(inner, tracer),
    engine: (inner) => traceEngine(inner, tracer),
    web: (inner) => (inner ? traceWebTools(inner, tracer) : null),
    flush,
    stop: async () => {
      stopSampler();
      stopRetention();
      await Promise.race([flush(), new Promise((r) => setTimeout(r, 2_000).unref?.())]);
      await recorder.stop();
    },
  };
}
