import type { ReactNode } from "react";
import { api } from "../api";
import type { LayerCard, OverviewResponse, SpanLayer } from "../api/types";
import { CatsStrip } from "../components/CatsStrip";
import { LineChart, StackedBars } from "../components/Charts";
import { Empty, Loaded, Metrics, PageHead, Sheet } from "../components/ui";
import { CATS_ORDER, LAYERS, ROLE_ORDER, roleColor, roleLabel } from "../lib/domain";
import { ms, num, pct, plural, usd } from "../lib/format";
import { useLoad } from "../lib/load";
import { rangeKey, RANGES, toRange } from "../lib/range";
import { href, Link, navigate, useLocation } from "../lib/router";

/** Where each layer's numbers open: the traces that spent the most time in it. */
const LAYER_TRACES: Record<SpanLayer, Record<string, string>> = {
  channel: { sort: "wallMs" },
  ai: { sort: "llmCalls" },
  tools: { sort: "toolCalls" },
  store: { sort: "turns" },
  owner: { sort: "ownerWaitMs" },
  runner: { sort: "turns" },
};

function LayerColumn({ card, children }: { card: LayerCard; children: ReactNode }) {
  const m = LAYERS[card.layer];
  return (
    <div className="layer-col" style={{ ["--c" as string]: m.color }}>
      <h3>
        <span className="letter" aria-hidden="true">{m.letter}</span>
        {m.label}
      </h3>
      <div className="blurb">{m.blurb}</div>
      <dl>{children}</dl>
    </div>
  );
}

function Row({ k, v, to, title }: { k: string; v: ReactNode; to?: string; title?: string }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{to ? <Link to={to} title={title ?? "Open the traces behind this number"}>{v}</Link> : v}</dd>
    </>
  );
}

export function Overview() {
  const loc = useLocation();
  const key = rangeKey(loc.params);
  const load = useLoad(() => api.overview(toRange(key)), [key]);
  return (
    <>
      <PageHead title="Overview" sub={`Where the time and the money went, ${RANGES[key].label.toLowerCase()}. Every number opens the requests behind it.`} />
      <Loaded load={load} rows={12}>
        {(o) => (o.requests === 0 ? <NoRequests range={RANGES[key].label.toLowerCase()} /> : <OverviewBody o={o} />)}
      </Loaded>
    </>
  );
}

function NoRequests({ range }: { range: string }) {
  return (
    <Sheet>
      <Empty title={`No requests ${range}`}>
        Ask the agent something from the panel, Telegram or the phone, or pick a longer range at the top. Requests show here as soon as they finish.
      </Empty>
    </Sheet>
  );
}

function OverviewBody({ o }: { o: OverviewResponse }) {
  const T = (p: Record<string, string | null>) => href("/monitor/traces", p);
  const pick = (from: number, to: number) => navigate(T({ from: String(from), to: String(to) }));
  const card = (l: LayerCard["layer"]) => o.layers.find((c) => c.layer === l)!;
  const failed = Math.round(o.requests * (1 - o.doneRate));
  const roles = [...o.series.costByRole].sort((a, b) => ROLE_ORDER.indexOf(a.role as never) - ROLE_ORDER.indexOf(b.role as never));
  const maxToolP95 = Math.max(1, ...o.slowestTools.map((t) => t.p95));
  const maxRoleCost = Math.max(0.0001, ...o.costliestRoles.map((r) => r.costUsd));
  const maxSite = Math.max(1, ...o.blockingSites.map((s) => s.blocks + s.handoffs));
  const ch = card("channel");
  const ai = card("ai");
  const tl = card("tools");
  const st = card("store");
  const work = Object.values(o.layerMs).reduce((a, b) => a + b, 0) || 1;

  return (
    <div className="stack">
      <Metrics
        items={[
          { label: "Requests", value: num(o.requests), sub: o.live.activeTraceId ? "1 running now" : "none running", to: T({}) },
          { label: "Done", value: pct(o.doneRate), sub: `${failed} did not finish`, to: T({ status: "failed" }), title: "Open the requests that did not finish" },
          { label: "Answer, p50", value: ms(o.answer.p50), sub: `p95 ${ms(o.answer.p95)}`, to: T({ sort: "answerMs" }) },
          { label: "First update, p50", value: ms(o.firstUpdate.p50), sub: `p95 ${ms(o.firstUpdate.p95)}`, to: T({ sort: "answerMs" }) },
          { label: "Cost", value: usd(o.costUsd), sub: `${usd(o.costPerRequest)} each; ${usd(o.afterAnswerCostUsd)} after answers`, to: T({ sort: "costUsd" }) },
          { label: "Cache hit", value: pct(o.cacheHitRate), sub: "of input tokens read from cache", to: href("/monitor/models") },
        ]}
      />

      <Sheet title="CATS: where the time went" aside={<span>share of work time across all agents</span>}>
        <CatsStrip layerMs={o.layerMs} hrefFor={(l) => T(LAYER_TRACES[l])} />
      </Sheet>

      <Sheet flush>
        <div className="layer-map">
          <LayerColumn card={ch}>
            <Row k="Calls" v={num(ch.calls)} to={T({})} />
            <Row k="Share of time" v={pct(ch.shareOfTime, 1)} />
            <Row k="Failed sends" v={num(ch.errors)} to={T({ errorsIn: "channel" })} />
            <Row k="Delivery p95" v={ms(ch.latency.p95)} to={href("/monitor/channels")} title="Open the channels screen" />
          </LayerColumn>
          <LayerColumn card={ai}>
            <Row k="Model calls" v={num(ai.calls)} to={href("/monitor/models")} title="Open the models screen" />
            <Row k="Share of time" v={pct(ai.shareOfTime, 1)} />
            <Row k="p95" v={ms(ai.latency.p95)} to={T({ sort: "llmCalls" })} />
            <Row k="Cost" v={usd(ai.costUsd)} to={T({ sort: "costUsd" })} />
            <Row k="Errors" v={num(ai.errors)} to={T({ errorsIn: "ai" })} />
          </LayerColumn>
          <LayerColumn card={tl}>
            <Row k="Tool calls" v={num(tl.calls)} to={href("/monitor/tools")} title="Open the tools screen" />
            <Row k="Share of time" v={pct(tl.shareOfTime, 1)} />
            <Row k="Errors" v={`${num(tl.errors)} (${pct(tl.errors / (tl.calls || 1), 1)})`} to={T({ errorsIn: "tools" })} />
            <Row k="p95" v={ms(tl.latency.p95)} to={T({ sort: "toolCalls" })} />
          </LayerColumn>
          <LayerColumn card={st}>
            <Row k="Operations" v={num(st.calls)} to={href("/monitor/store")} title="Open the store screen" />
            <Row k="Share of time" v={pct(st.shareOfTime, 1)} />
            <Row k="p95" v={ms(st.latency.p95)} to={href("/monitor/store")} title="Open the store screen" />
          </LayerColumn>
        </div>
        <div className="layer-foot">
          <Link to={T({ sort: "ownerWaitMs" })}>
            Waiting for you: <b className="mono">{ms(o.ownerWaitMs)}</b> ({pct(o.layerMs.owner / work)} of work time)
          </Link>
          <span>
            Runner glue: <b className="mono">{pct(o.layerMs.runner / work)}</b>
          </span>
        </div>
      </Sheet>

      <div className="grid two">
        <Sheet title="Time to answer" aside="click a point for its requests">
          <LineChart
            fmt={(v) => ms(v)}
            zeroIsGap
            onPick={pick}
            series={[
              { name: "p50", color: "var(--ink)", points: o.series.answerP50 },
              { name: "p95", color: "var(--graphite)", dashed: true, points: o.series.answerP95 },
            ]}
          />
        </Sheet>
        <Sheet title="Cost by role" aside="click a bar for its requests">
          <StackedBars fmt={(v) => usd(v)} onPick={pick} stacks={roles.map((r) => ({ name: roleLabel(r.role), color: roleColor(r.role), points: r.buckets }))} />
        </Sheet>
      </div>

      <div className="grid three">
        <Sheet title="Slowest tools" aside="p95" flush>
          <ul className="rank-list">
            {o.slowestTools.map((t) => (
              <li key={t.name}>
                <Link className="rank-name mono" to={T({ tool: t.name, sort: "wallMs" })}>{t.name}</Link>
                <span className="num">{ms(t.p95)} <span className="muted">{plural(t.calls, "call")}</span></span>
                <span className="bar"><i style={{ width: `${(t.p95 / maxToolP95) * 100}%` }} /></span>
              </li>
            ))}
          </ul>
        </Sheet>
        <Sheet title="Costliest roles" flush>
          <ul className="rank-list">
            {o.costliestRoles.map((r) => (
              <li key={r.role}>
                <Link className="rank-name" to={T({ role: r.role, sort: "costUsd" })}>{roleLabel(r.role)}</Link>
                <span className="num">{usd(r.costUsd)} <span className="muted">{plural(r.calls, "call")}</span></span>
                <span className="bar"><i style={{ width: `${(r.costUsd / maxRoleCost) * 100}%`, background: roleColor(r.role) }} /></span>
              </li>
            ))}
          </ul>
        </Sheet>
        <Sheet title="Sites that block" aside="bot checks and gate blocks, hand-offs" flush>
          {o.blockingSites.length === 0 ? (
            <Empty title="No site blocked the agent">Bot checks, refused clicks and hand-offs show here.</Empty>
          ) : (
            <ul className="rank-list">
              {o.blockingSites.map((s) => (
                <li key={s.site}>
                  <Link className="rank-name mono" to={T({ site: s.site })}>{s.site}</Link>
                  <span className="num">{num(s.blocks)} blocks, {num(s.handoffs)} hand-offs</span>
                  <span className="bar"><i style={{ width: `${((s.blocks + s.handoffs) / maxSite) * 100}%`, background: "var(--saffron)" }} /></span>
                </li>
              ))}
            </ul>
          )}
        </Sheet>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        {CATS_ORDER.map((l) => LAYERS[l].label).join(" → ")}: the layers a request passes, in order.
      </p>
    </div>
  );
}
