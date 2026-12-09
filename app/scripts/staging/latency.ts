export {};
/**
 * Live panel latency, read-only: N sequential GETs of the live /state (default 50), then p50,
 * p95 and max in ms. Used to show staging does not slow the live app.
 *
 *   tsx scripts/staging/latency.ts [url] [count]
 */
const url = process.argv[2] ?? "http://127.0.0.1:4200/state";
const count = Number(process.argv[3] ?? 50);

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

const times: number[] = [];
let failures = 0;
for (let i = 0; i < count; i++) {
  const t0 = performance.now();
  const res = await fetch(url).catch(() => null);
  if (res) await res.arrayBuffer();
  times.push(performance.now() - t0);
  if (!res?.ok) failures++;
  await new Promise((r) => setTimeout(r, 50));
}
const sorted = [...times].sort((a, b) => a - b);
const r = (n: number) => Math.round(n * 10) / 10;
console.log(JSON.stringify({ url, count, failures, p50: r(pct(sorted, 50)), p95: r(pct(sorted, 95)), max: r(sorted.at(-1)!), at: new Date().toISOString() }));
