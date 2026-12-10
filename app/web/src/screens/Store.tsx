import { api } from "../api";
import type { StoreResponse } from "../api/types";
import { DataTable } from "../components/DataTable";
import { CellBar, Loaded, Metrics, PageHead, Sheet } from "../components/ui";
import { ago, bytes, ms, num, pct, tokens } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, toRange } from "../lib/range";
import { useLocation } from "../lib/router";

type MethodRow = StoreResponse["methods"][number];

export function Store() {
  const loc = useLocation();
  const key = rangeKey(loc.params);
  const load = useLoad(() => api.store(toRange(key)), [key]);
  return (
    <>
      <PageHead title="Store" sub="Time and calls per store method, the size of every table, memory and retrieval, and telemetry's own size. Whether the database or memory costs time." />
      <Loaded load={load} rows={10}>
        {(d) => {
          const totalMs = d.methods.reduce((a, m) => a + m.totalMs, 0);
          const maxMs = Math.max(1, ...d.methods.map((m) => m.totalMs));
          const maxBytes = Math.max(1, ...d.tables.map((t) => t.bytes));
          return (
            <div className="stack">
              <Metrics
                items={[
                  { label: "Store time", value: ms(totalMs), sub: `${num(d.methods.reduce((a, m) => a + m.calls, 0))} operations` },
                  { label: "Database size", value: bytes(d.tables.reduce((a, t) => a + t.bytes, 0)), sub: `${d.tables.length} tables` },
                  { label: "Memory", value: num(d.memory.episodes), sub: `episodes, ${d.memory.skills} skills, ${d.memory.facts} facts` },
                  { label: "Packed into prompts, p50", value: tokens(d.memory.packedTokens.p50), sub: `tokens per retrieval, p95 ${tokens(d.memory.packedTokens.p95)}` },
                  { label: "Telemetry", value: bytes(d.telemetry.bytes), sub: d.telemetry.lastCleanup ? `cleaned ${ago(d.telemetry.lastCleanup)}` : "not cleaned yet" },
                ]}
              />
              <Sheet title="Store methods" aside="counted per call, not stored as spans" flush>
                <DataTable<MethodRow>
                  label="Store methods"
                  rows={d.methods}
                  rowKey={(m) => m.method}
                  defaultSort={{ key: "total", order: "desc" }}
                  exportName="store-methods"
                  exportRow={(m) => ({ method: m.method, calls: m.calls, p50Ms: m.latency.p50, p95Ms: m.latency.p95, maxMs: m.latency.max, totalMs: m.totalMs })}
                  columns={[
                    { key: "method", label: "Method", sort: (m) => m.method, render: (m) => <span className="mono">{m.method}</span> },
                    { key: "calls", label: "Calls", num: true, sort: (m) => m.calls, render: (m) => num(m.calls) },
                    { key: "p50", label: "p50", num: true, sort: (m) => m.latency.p50, render: (m) => ms(m.latency.p50) },
                    { key: "p95", label: "p95", num: true, sort: (m) => m.latency.p95, render: (m) => ms(m.latency.p95) },
                    { key: "max", label: "Slowest", num: true, sort: (m) => m.latency.max, render: (m) => ms(m.latency.max) },
                    { key: "total", label: "Total time", num: true, sort: (m) => m.totalMs, render: (m) => <CellBar value={m.totalMs} max={maxMs}>{ms(m.totalMs)}</CellBar> },
                  ]}
                />
              </Sheet>
              <div className="grid two">
                <Sheet title="Tables" flush>
                  <DataTable
                    label="Tables"
                    rows={d.tables}
                    rowKey={(t) => t.table}
                    defaultSort={{ key: "bytes", order: "desc" }}
                    exportName="tables"
                    columns={[
                      { key: "table", label: "Table", sort: (t) => t.table, render: (t) => <span className="mono">{t.table}</span> },
                      { key: "rows", label: "Rows", num: true, sort: (t) => t.rows, render: (t) => num(t.rows) },
                      { key: "bytes", label: "Size", num: true, sort: (t) => t.bytes, render: (t) => <CellBar value={t.bytes} max={maxBytes}>{bytes(t.bytes)}</CellBar> },
                    ]}
                  />
                </Sheet>
                <div className="stack">
                  <Sheet title="Memory">
                    <dl className="kv">
                      <dt>Episodes</dt>
                      <dd className="mono">{num(d.memory.episodes)}</dd>
                      <dt>Skills</dt>
                      <dd className="mono">{num(d.memory.skills)}</dd>
                      <dt>Facts</dt>
                      <dd className="mono">{num(d.memory.facts)}</dd>
                      <dt>Retrievals</dt>
                      <dd className="mono">{num(d.memory.retrievals)}</dd>
                      <dt>Retrieval cache hit</dt>
                      <dd className="mono">{pct(d.memory.cacheHitRate)}</dd>
                    </dl>
                  </Sheet>
                  <Sheet title="Telemetry's own size">
                    <dl className="kv">
                      <dt>Spans</dt>
                      <dd className="mono">{num(d.telemetry.spans)}</dd>
                      <dt>Payloads</dt>
                      <dd className="mono">{num(d.telemetry.payloads)}</dd>
                      <dt>Size</dt>
                      <dd className="mono">{bytes(d.telemetry.bytes)}</dd>
                      <dt>Oldest span</dt>
                      <dd className="mono">{d.telemetry.oldest ? ago(d.telemetry.oldest) : "–"}</dd>
                      <dt>Last clean-up</dt>
                      <dd className="mono">{d.telemetry.lastCleanup ? ago(d.telemetry.lastCleanup) : "never"}</dd>
                    </dl>
                  </Sheet>
                </div>
              </div>
            </div>
          );
        }}
      </Loaded>
    </>
  );
}
