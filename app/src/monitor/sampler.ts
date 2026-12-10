/**
 * Gauges read on a timer into per-minute points: free memory against the guard's floor, queue
 * lengths, the recorder's own backlog. main.ts hands in the readers, so the monitor imports
 * nothing from the runner. A reader that throws is skipped for that tick.
 */
import type { MetricBuffer } from "./metrics";

export interface Gauge {
  name: string;
  read(): number | Promise<number>;
}

/** Starts sampling every `intervalMs`; returns a stop function. */
export function startSampler(metrics: MetricBuffer, gauges: readonly Gauge[], intervalMs = 15_000): () => void {
  const timer = setInterval(() => {
    for (const gauge of gauges) {
      void (async () => {
        try {
          const value = await gauge.read();
          if (Number.isFinite(value)) metrics.add(gauge.name, value, 1);
        } catch {
          // A gauge that cannot be read is skipped this time.
        }
      })();
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
