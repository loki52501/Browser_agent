import { useEffect, useState } from "react";
import { api } from "../api";
import type { AuditOutcome, AuditRow, FailedByIp, FailedByUsername, SecuritySummaryResponse, SessionRow, SessionsResponse } from "../api/types";
import { StackedBars } from "../components/Charts";
import { DataTable } from "../components/DataTable";
import { CellBar, Chip, Empty, ErrorState, Loaded, Loading, PageHead, Sheet, Status, Tag, type MetricProps, Metrics } from "../components/ui";
import { ago, num, plural, shortId, when } from "../lib/format";
import { useLoad, type Load } from "../lib/load";
import { defaultRangeFor, RANGES, rangeKey, toRange, type RangeKey } from "../lib/range";
import { setParams, useLocation } from "../lib/router";

/** Signed in and failed: a pair checked for colour-blind separation in light and dark (dataviz validator). */
const OK_COLOR = "var(--r-compose)";
const FAIL_COLOR = "var(--brick)";

const OUTCOMES: AuditOutcome[] = ["ok", "fail", "denied"];

function outcomeStatus(o: AuditOutcome) {
  return <Status value={o === "fail" ? "failed" : o} label={o} />;
}

export function Security() {
  const loc = useLocation();
  const key = rangeKey(loc.params, defaultRangeFor(loc.path));
  const user = loc.params.get("user") ?? undefined;
  const summary = useLoad(() => api.security.summary({ ...toRange(key), user }), [key, user]);
  const sessions = useLoad(() => api.security.sessions(user), [user]);
  const users = summary.data?.users ?? null;

  return (
    <>
      <PageHead
        title="Security"
        sub="Who signed in and who tried: sign-ins over time, failed tries by address and name, live sessions you can end, and the audit log."
        actions={
          users ? (
            <select className="select" aria-label="Whose events" value={user ?? ""} onChange={(e) => setParams({ user: e.target.value || null, cursor: null })}>
              <option value="">Everyone</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {`${u.username} (${u.role}${u.status === "active" ? "" : `, ${u.status}`})`}
                </option>
              ))}
            </select>
          ) : null
        }
      />
      <Loaded load={summary} rows={8}>
        {(d) => (
          <div className="stack">
            {d.scope.everyone ? null : (
              <div className="notice">
                Showing <b>{d.scope.user?.username}</b>
                {d.scope.user?.id === d.scope.self.id ? " (you)" : ""} only.
              </div>
            )}
            <Metrics items={tiles(d, key)} />
            <LoginsChart d={d} rangeLabel={RANGES[key].label.toLowerCase()} />
            <div className="grid two">
              <Sheet title="Failed sign-ins by address" aside="click to filter the log" flush>
                <DataTable<FailedByIp>
                  label="Failed sign-ins by address"
                  rows={d.failedByIp}
                  rowKey={(r) => r.ip}
                  onRowClick={(r) => setParams({ ip: r.ip, action: "login", outcome: "fail" })}
                  empty={<Empty title="No failed sign-ins">Nobody typed a wrong password in this range.</Empty>}
                  columns={[
                    { key: "ip", label: "Address", render: (r) => <span className="mono">{r.ip}</span> },
                    { key: "count", label: "Failed", num: true, render: (r) => <CellBar value={r.count} max={d.failedByIp[0]?.count ?? 1}>{num(r.count)}</CellBar> },
                    { key: "names", label: "Names tried", num: true, render: (r) => num(r.usernames) },
                    { key: "last", label: "Last", num: true, render: (r) => ago(r.lastAt) },
                  ]}
                />
              </Sheet>
              <Sheet title="Failed sign-ins by name" aside="names with no account are guesses" flush>
                <DataTable<FailedByUsername>
                  label="Failed sign-ins by name"
                  rows={d.failedByUsername}
                  rowKey={(r) => r.username}
                  empty={<Empty title="No failed sign-ins">Nobody typed a wrong password in this range.</Empty>}
                  columns={[
                    { key: "name", label: "Name typed", render: (r) => <span><span className="mono">{r.username || "(empty)"}</span> {r.known ? <Tag tone="needs">account</Tag> : <Tag>no account</Tag>}</span> },
                    { key: "count", label: "Failed", num: true, render: (r) => <CellBar value={r.count} max={d.failedByUsername[0]?.count ?? 1}>{num(r.count)}</CellBar> },
                    { key: "ips", label: "Addresses", num: true, render: (r) => num(r.ips) },
                    { key: "last", label: "Last", num: true, render: (r) => ago(r.lastAt) },
                  ]}
                />
              </Sheet>
            </div>
            {d.lockedUsers?.length || d.disabledUsers?.length || d.rateLimited?.total ? <Watchlist d={d} /> : null}
          </div>
        )}
      </Loaded>
      <div className="stack" style={{ marginTop: 14 }}>
        <Sessions load={sessions} />
        <AuditLog actions={summary.data?.actions ?? []} user={user} rangeKey={key} />
      </div>
    </>
  );
}

function tiles(d: SecuritySummaryResponse, key: RangeKey): MetricProps[] {
  const out: MetricProps[] = [
    { label: "Sign-ins", value: num(d.logins.ok), sub: RANGES[key].label.toLowerCase() },
    { label: "Failed sign-ins", value: <span style={d.logins.fail ? { color: "var(--brick)" } : undefined}>{num(d.logins.fail)}</span>, sub: `${plural(d.failedByIp.length, "address", "addresses")}` },
    { label: "Throttled tries", value: num(d.throttled), sub: d.lockedUsers ? `${plural(d.lockedUsers.length, "account")} backing off now` : "refused while backing off" },
    { label: "Live sessions", value: num(d.activeSessions) },
    { label: "Access refused", value: num(d.accessDenials), sub: "pages above the role" },
  ];
  if (d.csrfRefusals !== null) out.push({ label: "Cross-site refusals", value: num(d.csrfRefusals), sub: "writes from another origin" });
  if (d.disabledUsers) out.push({ label: "Disabled accounts", value: num(d.disabledUsers.length) });
  if (d.rateLimited) out.push({ label: "Rate-limited (429)", value: num(d.rateLimited.total), sub: `public port, since ${when(d.rateLimited.since)}` });
  if (d.unknownCallers !== null) out.push({ label: "Unknown callers", value: num(d.unknownCallers), sub: "refused on the phone" });
  if (d.unknownChats !== null) out.push({ label: "Unknown chats", value: num(d.unknownChats), sub: "refused on Telegram" });
  return out;
}

function LoginsChart({ d, rangeLabel }: { d: SecuritySummaryResponse; rangeLabel: string }) {
  const per = d.logins.bucketMs >= 86_400_000 ? "day" : "hour";
  const stacks = [
    { name: "Signed in", color: OK_COLOR, points: d.logins.buckets.map((b) => ({ t: b.t, value: b.ok })) },
    { name: "Failed", color: FAIL_COLOR, points: d.logins.buckets.map((b) => ({ t: b.t, value: b.fail })) },
  ];
  return (
    <Sheet title={`Sign-ins per ${per}, ${rangeLabel}`} aside="click a bar for its log rows">
      {d.logins.ok + d.logins.fail === 0 ? (
        <Empty title="No sign-ins in this range">Pick a longer range at the top.</Empty>
      ) : (
        <StackedBars stacks={stacks} fmt={(v) => num(Math.round(v))} height={190} onPick={(from, to) => setParams({ from, to, action: "login" })} />
      )}
    </Sheet>
  );
}

function Watchlist({ d }: { d: SecuritySummaryResponse }) {
  return (
    <div className="grid two">
      <Sheet title="Accounts to look at">
        {d.lockedUsers?.length ? (
          <p style={{ margin: "0 0 8px" }}>
            Backing off now:{" "}
            {d.lockedUsers.map((l) => (
              <Tag key={l.username} tone="needs">{`${l.username} until ${when(l.until)}`}</Tag>
            ))}
          </p>
        ) : null}
        {d.disabledUsers?.length ? (
          <p style={{ margin: 0 }}>
            Disabled:{" "}
            {d.disabledUsers.map((u) => (
              <Tag key={u.id}>{u.username}</Tag>
            ))}
          </p>
        ) : null}
        {!d.lockedUsers?.length && !d.disabledUsers?.length ? <p className="muted" style={{ margin: 0 }}>No account is backing off or disabled.</p> : null}
      </Sheet>
      <Sheet title="Rate-limited on the public port" aside="since this process started" flush>
        <DataTable<{ rule: string; count: number }>
          label="Rate-limit hits by rule"
          rows={d.rateLimited?.byRule ?? []}
          rowKey={(r) => r.rule}
          empty={<Empty title="No 429s">No address went over a limit.</Empty>}
          columns={[
            { key: "rule", label: "Rule", render: (r) => <span className="mono">{r.rule}</span> },
            { key: "count", label: "429s", num: true, render: (r) => num(r.count) },
          ]}
          foot={d.rateLimited?.byIp.length ? <span>Most limited: {d.rateLimited.byIp.slice(0, 3).map((r) => `${r.ip} (${r.count})`).join(", ")}</span> : undefined}
        />
      </Sheet>
    </div>
  );
}

function Sessions({ load }: { load: Load<SessionsResponse> }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revoke = async (s: SessionRow) => {
    setBusy(s.id);
    setError(null);
    try {
      await api.security.revoke(s.id);
      if (s.current) location.assign("/login");
      else load.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Sheet title="Live sessions" aside="ending one needs your password from the last 10 minutes" flush>
      {error ? <div className="notice" data-tone="failed" style={{ margin: 10 }}>{error}</div> : null}
      <Loaded load={load} rows={3}>
        {(d) => (
          <DataTable<SessionRow>
            label="Live sessions"
            rows={d.items}
            rowKey={(s) => s.id}
            empty={<Empty title="No live sessions" />}
            columns={[
              { key: "user", label: "User", render: (s) => <span><b>{s.username}</b> <span className="muted">{s.role}</span> {s.current ? <Tag tone="done">this browser</Tag> : null}</span> },
              { key: "ip", label: "Address", render: (s) => <span className="mono">{s.ip ?? "–"}</span> },
              { key: "ua", label: "Browser", render: (s) => <span className="muted" title={s.userAgent ?? ""}>{browserOf(s.userAgent)}</span> },
              { key: "since", label: "Signed in", num: true, render: (s) => when(s.createdAt) },
              { key: "seen", label: "Last seen", num: true, render: (s) => ago(s.lastSeenAt) },
              { key: "ends", label: "Ends by", num: true, render: (s) => when(Math.min(s.idleExpiresAt, s.absoluteExpiresAt)) },
              {
                key: "revoke",
                label: "",
                render: (s) =>
                  s.revocable ? (
                    <button className="btn small danger" disabled={busy === s.id} onClick={() => void revoke(s)} aria-label={`End ${s.username}'s session from ${s.ip ?? "unknown address"}`}>
                      {busy === s.id ? "Ending…" : "End session"}
                    </button>
                  ) : null,
              },
            ]}
          />
        )}
      </Loaded>
    </Sheet>
  );
}

function browserOf(ua: string | null): string {
  if (!ua) return "–";
  const name = /Firefox\/|Edg\/|Chrome\/|Safari\//.exec(ua)?.[0]?.replace("/", "") ?? "Other";
  const os = /Windows|Mac OS X|Android|iPhone|Linux/.exec(ua)?.[0] ?? "";
  return `${name === "Edg" ? "Edge" : name}${os ? ` on ${os.replace("Mac OS X", "macOS")}` : ""}`;
}

/** The audit log: filters live in the address, pages load on demand from the id cursor. */
function AuditLog({ actions, user, rangeKey: key }: { actions: string[]; user?: string; rangeKey: RangeKey }) {
  const loc = useLocation();
  const p = loc.params;
  const action = p.get("action") ?? undefined;
  const outcome = (p.get("outcome") as AuditOutcome | null) ?? undefined;
  const ip = p.get("ip") ?? undefined;
  const picked = p.get("from") && p.get("to") ? { from: Number(p.get("from")), to: Number(p.get("to")) } : null;
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [ipText, setIpText] = useState(ip ?? "");
  useEffect(() => setIpText(ip ?? ""), [ip]);

  const query = { user, action, outcome, ip, ...(picked ?? toRange(key)), limit: 50 };
  const deps = [user, action, outcome, ip, picked?.from, picked?.to, key];

  useEffect(() => {
    let stale = false;
    setRows(null);
    setError(null);
    api.security.audit(query).then(
      (page) => {
        if (stale) return;
        setRows(page.items);
        setCursor(page.nextCursor);
      },
      (e: unknown) => !stale && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      stale = true;
    };
  }, deps);

  const loadMore = async () => {
    if (!cursor) return;
    setMore(true);
    try {
      const page = await api.security.audit({ ...query, cursor });
      setRows((r) => [...(r ?? []), ...page.items]);
      setCursor(page.nextCursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMore(false);
    }
  };

  return (
    <Sheet title="Audit log" aside="newest first; append-only" flush id="audit">
      <div className="filters" style={{ padding: "10px 12px 0" }}>
        <select className="select" aria-label="Action" value={action ?? ""} onChange={(e) => setParams({ action: e.target.value || null })}>
          <option value="">Every action</option>
          {actions.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <select className="select" aria-label="Outcome" value={outcome ?? ""} onChange={(e) => setParams({ outcome: e.target.value || null })}>
          <option value="">Any outcome</option>
          {OUTCOMES.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
        <input
          className="input mono"
          style={{ width: 170 }}
          aria-label="Address"
          placeholder="address, e.g. 203.0.113.9"
          value={ipText}
          onChange={(e) => setIpText(e.target.value)}
          onBlur={() => setParams({ ip: ipText.trim() || null })}
          onKeyDown={(e) => e.key === "Enter" && setParams({ ip: ipText.trim() || null })}
        />
        {picked ? <Chip label="between" value={`${when(picked.from)} and ${when(picked.to)}`} onClear={() => setParams({ from: null, to: null })} /> : <span className="muted">{RANGES[key].label.toLowerCase()}</span>}
        {action || outcome || ip || picked ? (
          <button className="btn small ghost" onClick={() => setParams({ action: null, outcome: null, ip: null, from: null, to: null })}>
            Clear filters
          </button>
        ) : null}
      </div>
      {error && !rows ? <ErrorState message={error} /> : null}
      {!rows && !error ? <Loading rows={6} /> : null}
      {rows ? (
        <DataTable<AuditRow>
          label="Audit log"
          rows={rows}
          rowKey={(r) => r.id}
          empty={<Empty title="No events match">Clear a filter or pick a longer range.</Empty>}
          exportName="audit-log"
          exportRow={(r) => ({ ...r, at: new Date(r.at).toISOString(), detail: JSON.stringify(r.detail) })}
          foot={
            <span style={{ display: "inline-flex", gap: 10, alignItems: "center" }}>
              {plural(rows.length, "event")}
              {cursor ? (
                <button className="btn small" disabled={more} onClick={() => void loadMore()}>
                  {more ? "Loading…" : "Load older"}
                </button>
              ) : null}
            </span>
          }
          columns={[
            { key: "at", label: "When", render: (r) => <span className="mono">{when(r.at)}</span> },
            { key: "action", label: "Action", render: (r) => <span className="mono">{r.action}</span> },
            { key: "outcome", label: "Outcome", render: (r) => outcomeStatus(r.outcome) },
            { key: "user", label: "User", render: (r) => r.username ?? <span className="muted">–</span> },
            { key: "target", label: "Target", render: (r) => <span className="mono" title={r.target ?? ""}>{r.target ? (r.target.length > 40 ? `${shortId(r.target)}…` : r.target) : "–"}</span> },
            { key: "ip", label: "Address", render: (r) => (r.ip ? <button className="btn small ghost mono" onClick={() => setParams({ ip: r.ip })} title="Only this address">{r.ip}</button> : <span className="muted">–</span>) },
            { key: "detail", label: "Detail", render: (r) => <span className="muted mono">{Object.keys(r.detail).length ? Object.entries(r.detail).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ") : ""}</span> },
          ]}
        />
      ) : null}
    </Sheet>
  );
}
