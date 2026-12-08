import { api } from "../api";
import type { ChannelsResponse } from "../api/types";
import { DataTable } from "../components/DataTable";
import { Empty, Loaded, Metrics, PageHead, Sheet, Tag } from "../components/ui";
import { ms, num, pct } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, RANGES, toRange } from "../lib/range";
import { href, useLocation } from "../lib/router";

type ChannelRow = ChannelsResponse["channels"][number];
type PathRow = ChannelsResponse["paths"][number];

const ROUTING_WORDS: Record<string, string> = {
  started_task: "started a task",
  queued_task: "queued behind another",
  injected_to_active: "added to the running task",
  answered_question: "answered a question",
  cancelled: "cancelled",
  replayed_skill: "replayed a skill",
  rejected_secret: "refused: looked like a passcode",
  replied: "replied without a task",
};

export function Channels() {
  const loc = useLocation();
  const key = rangeKey(loc.params);
  const load = useLoad(() => api.channels(toRange(key)), [key]);
  return (
    <>
      <PageHead title="Channels" sub="How requests come in and answers go out: routing, time in the queue, first update and answer per channel, deliveries and retries. Which channel is slow or loses messages." />
      <Loaded load={load} rows={10}>
        {(d) => {
          const inbound = d.channels.reduce((a, c) => a + c.inbound, 0);
          if (inbound === 0)
            return (
              <Sheet>
                <Empty title={`No messages ${RANGES[key].label.toLowerCase()}`}>Pick a longer range at the top.</Empty>
              </Sheet>
            );
          const out = d.channels.reduce((a, c) => a + c.outbound, 0);
          const failed = d.channels.reduce((a, c) => a + c.failed, 0);
          const maxPath = Math.max(1, ...d.paths.map((p) => p.count));
          return (
            <div className="stack">
              <Metrics
                items={[
                  { label: "Messages in", value: num(inbound), to: href("/monitor/traces") },
                  { label: "Deliveries out", value: num(out), sub: `${num(failed)} failed attempts, all retried`, to: href("/monitor/traces", { errorsIn: "channel" }) },
                  { label: "Phone calls", value: num(d.phone.calls), sub: `${d.phone.answeredLive} answered live, ${d.phone.callbacks} call-backs, ${d.phone.voicemail} voicemail`, to: href("/monitor/traces", { channel: "phone" }) },
                  { label: "Voice tool round trip, p50", value: ms(d.phone.toolRoundTrip.p50), sub: `p95 ${ms(d.phone.toolRoundTrip.p95)}` },
                ]}
              />
              <Sheet title="By channel" aside="click a row for its requests" flush>
                <DataTable<ChannelRow>
                  label="Channels"
                  rows={d.channels.filter((c) => c.inbound + c.outbound > 0)}
                  rowKey={(c) => c.channel}
                  rowHref={(c) => href("/monitor/traces", { channel: c.channel })}
                  exportName="channels"
                  exportRow={(c) => ({ channel: c.channel, inbound: c.inbound, routing: c.routing, queueP50: c.queue.p50, firstUpdateP50: c.firstUpdate.p50, answerP50: c.answer.p50, answerP95: c.answer.p95, outbound: c.outbound, failed: c.failed, retries: c.retries, deliveryP95: c.delivery.p95 })}
                  columns={[
                    { key: "channel", label: "Channel", render: (c) => <b>{c.channel}</b> },
                    { key: "in", label: "In", num: true, sort: (c) => c.inbound, render: (c) => num(c.inbound) },
                    {
                      key: "routing",
                      label: "Routed to",
                      render: (c) => (
                        <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
                          {Object.entries(c.routing).sort((a, b) => b[1] - a[1]).map(([r, n]) => (
                            <Tag key={r} tone={r === "rejected_secret" ? "needs" : undefined}>{`${ROUTING_WORDS[r] ?? r} ${n}`}</Tag>
                          ))}
                        </span>
                      ),
                    },
                    { key: "queue", label: "Queue p95", num: true, sort: (c) => c.queue.p95, render: (c) => ms(c.queue.p95) },
                    { key: "first", label: "First update p50", num: true, sort: (c) => c.firstUpdate.p50, render: (c) => ms(c.firstUpdate.p50) },
                    { key: "answer", label: "Answer p50 / p95", num: true, sort: (c) => c.answer.p50, render: (c) => `${ms(c.answer.p50)} / ${ms(c.answer.p95)}` },
                    { key: "out", label: "Out", num: true, sort: (c) => c.outbound, render: (c) => num(c.outbound) },
                    { key: "failed", label: "Failed", num: true, sort: (c) => c.failed, render: (c) => (c.failed ? <span style={{ color: "var(--brick)" }}>{`${c.failed} (${pct(c.failed / (c.outbound || 1), 1)})`}</span> : <span className="muted">0</span>) },
                    { key: "retries", label: "Retries", num: true, sort: (c) => c.retries, render: (c) => num(c.retries) },
                    { key: "delivery", label: "Delivery p95", num: true, sort: (c) => c.delivery.p95, render: (c) => ms(c.delivery.p95) },
                  ]}
                />
              </Sheet>
              <Sheet title="Paths requests take" aside="in on a channel, how it was routed, where the answer went" flush>
                <DataTable<PathRow>
                  label="Paths"
                  rows={d.paths}
                  rowKey={(p) => `${p.from}|${p.routing}|${p.to.join(",")}`}
                  rowHref={(p) => href("/monitor/traces", { channel: p.from })}
                  defaultSort={{ key: "count", order: "desc" }}
                  exportName="channel-paths"
                  columns={[
                    { key: "path", label: "Path", render: (p) => <span><b>{p.from}</b> <span className="muted">→</span> {ROUTING_WORDS[p.routing] ?? p.routing} <span className="muted">→</span> <b>{p.to.length ? p.to.join(" and ") : "no answer sent"}</b></span> },
                    { key: "count", label: "Requests", num: true, sort: (p) => p.count, render: (p) => (
                      <span className="cell-bar">{num(p.count)}<span className="track" style={{ width: 160 }}><span className="fill" style={{ display: "block", width: `${(p.count / maxPath) * 100}%`, background: "var(--l-channel)" }} /></span></span>
                    ) },
                  ]}
                />
              </Sheet>
            </div>
          );
        }}
      </Loaded>
    </>
  );
}
