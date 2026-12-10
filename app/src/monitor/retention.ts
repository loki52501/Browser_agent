/** Hourly clean-up: spans and payloads and metrics past their keep time are deleted; summaries stay. */
import type { Store } from "../model/store/Store";
import type { MetricBuffer } from "./metrics";

export interface RetentionDays {
  spans: number;
  payloads: number;
  metrics: number;
}

const DAY = 24 * 3600_000;

/** One clean-up pass; the counts go to the metrics so the Store screen can show them. */
export async function cleanUp(store: Store, days: RetentionDays, metrics: MetricBuffer, now = Date.now()): Promise<void> {
  try {
    const deleted = await store.telemetry.deleteBefore({
      spans: new Date(now - days.spans * DAY),
      payloads: new Date(now - days.payloads * DAY),
      metrics: new Date(now - days.metrics * DAY),
    });
    metrics.add("telemetry.cleanup.spans", deleted.spans, 1);
    metrics.add("telemetry.cleanup.payloads", deleted.payloads, 1);
    metrics.add("telemetry.cleanup.metrics", deleted.metrics, 1);
  } catch {
    metrics.add("telemetry.cleanup.errors", 1, 1);
  }
}

/** Runs a clean-up a minute after start, then every hour; returns a stop function. */
export function startRetention(store: Store, days: RetentionDays, metrics: MetricBuffer): () => void {
  const first = setTimeout(() => void cleanUp(store, days, metrics), 60_000);
  const hourly = setInterval(() => void cleanUp(store, days, metrics), 3600_000);
  first.unref?.();
  hourly.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(hourly);
  };
}
