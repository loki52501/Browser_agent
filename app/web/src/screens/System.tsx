import { api } from "../api";
import { LineChart } from "../components/Charts";
import { Loaded, Metrics, PageHead, Sheet, Tag } from "../components/ui";
import { ROLE_ORDER, ROLES } from "../lib/domain";
import { ago, num } from "../lib/format";
import { useLoad } from "../lib/load";
import { href, Link } from "../lib/router";

export function System() {
  const load = useLoad(() => api.system(), []);
  return (
    <>
      <PageHead title="System" sub="Free memory against the helpers' floor, queues, dropped spans, the running version and the model for each role. Whether the server or the monitoring itself is the limit." />
      <Loaded load={load} rows={10}>
        {(d) => {
          const lowest = Math.min(...d.memory.freeMb.map((b) => b.value));
          return (
            <div className="stack">
              <Metrics
                items={[
                  { label: "Code version", value: <span className="mono">{d.codeVersion}</span>, sub: `up since ${ago(d.startedAt)}`, to: href("/monitor/traces", { codeVersion: d.codeVersion }) },
                  { label: "Restarts", value: num(d.restarts), sub: "in the last 7 days" },
                  { label: "Lowest free memory", value: `${num(lowest)} MB`, sub: `floor ${num(d.memory.floorMb)} MB` },
                  { label: "Helpers refused for memory", value: num(d.memory.helpersRefused), to: href("/monitor/tools") },
                  { label: "Queues", value: `${d.queues.tasks} / ${d.queues.outbox}`, sub: `tasks / outbox; ${d.queues.telemetry} spans waiting to write` },
                  { label: "Dropped spans", value: num(d.droppedSpans), sub: d.droppedSpans ? "telemetry fell behind" : "none: telemetry keeps up" },
                ]}
              />
              <Sheet title="Free memory" aside={`helpers wait below the floor of ${num(d.memory.floorMb)} MB`}>
                <LineChart
                  fmt={(v) => `${num(v)} MB`}
                  series={[
                    { name: "free memory", color: "var(--l-store)", points: d.memory.freeMb },
                    { name: "floor", color: "var(--brick)", dashed: true, points: d.memory.freeMb.map((b) => ({ t: b.t, value: d.memory.floorMb })) },
                  ]}
                />
              </Sheet>
              <div className="grid two">
                <Sheet title="Model per role" aside={<Link to="/settings">Change on Settings</Link>} flush>
                  <table className="data" aria-label="Model per role">
                    <tbody>
                      {ROLE_ORDER.map((role) => {
                        const r = d.roles.find((x) => x.role === role);
                        return (
                          <tr key={role}>
                            <td>{ROLES[role].label}</td>
                            <td className="mono">{r ? r.model : "environment default"}</td>
                            <td className="graphite">{r?.providerId}</td>
                            <td className="graphite">{r?.effort ? `effort ${r.effort}` : ""}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </Sheet>
                <Sheet title="Monitoring">
                  <dl className="kv">
                    <dt>Recording</dt>
                    <dd>{d.monitor.mode === "on" ? "on" : <Tag tone="needs">off (MONITOR=off)</Tag>}</dd>
                    <dt>Payloads</dt>
                    <dd>{d.monitor.payloads}, kept {d.monitor.payloadDays} days</dd>
                    <dt>Spans kept</dt>
                    <dd>{d.monitor.spanDays} days</dd>
                    <dt>Models without a price</dt>
                    <dd>
                      {d.missingPrices.length ? (
                        <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
                          {d.missingPrices.map((m) => (
                            <Tag key={m} tone="needs" mono>{m}</Tag>
                          ))}
                          <Link to="/settings">add prices</Link>
                        </span>
                      ) : (
                        "none"
                      )}
                    </dd>
                  </dl>
                </Sheet>
              </div>
            </div>
          );
        }}
      </Loaded>
    </>
  );
}
