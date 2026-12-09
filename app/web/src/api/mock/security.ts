/** A seeded week of sign-ins for the Security page in a VITE_DATA=mock build. */
import type { AuditRow, SessionRow } from "../../../../src/accounts/securityApi";
import type { Api } from "../types";

const HOUR = 3_600_000;
const OWNER = { id: "00000000-0000-4000-8000-000000000001", username: "owner", role: "owner" as const };

function seed(): { rows: AuditRow[]; sessions: SessionRow[] } {
  const now = Date.now();
  const rows: AuditRow[] = [];
  let id = 1;
  for (let h = 7 * 24; h > 0; h--) {
    const at = now - h * HOUR;
    if (h % 9 === 0) rows.push({ id: String(id++), at, userId: OWNER.id, username: OWNER.username, action: "login", target: OWNER.username, ip: "100.64.0.2", outcome: "ok", detail: {} });
  }
  for (let i = 0; i < 14; i++) {
    rows.push({ id: String(id++), at: now - 2 * HOUR + i * 20_000, userId: null, username: null, action: "login", target: i % 3 ? "admin" : "root", ip: "203.0.113.9", outcome: "fail", detail: { reason: "credentials" } });
  }
  rows.sort((a, b) => Number(b.id) - Number(a.id));
  const sessions: SessionRow[] = [
    { id: "s1", userId: OWNER.id, username: OWNER.username, role: "owner", ip: "100.64.0.2", userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131", createdAt: now - 3 * HOUR, lastSeenAt: now - 60_000, idleExpiresAt: now + 7 * 24 * HOUR, absoluteExpiresAt: now + 29 * 24 * HOUR, current: true, revocable: true },
  ];
  return { rows, sessions };
}

let data: ReturnType<typeof seed> | null = null;
const world = () => (data ??= seed());

export const mockSecurity: Api["security"] = {
  summary: async () => {
    const { rows, sessions } = world();
    const to = Date.now();
    const from = to - 7 * 24 * HOUR;
    const buckets = [];
    for (let t = Math.floor(from / HOUR) * HOUR; t < to; t += HOUR) {
      const inHour = rows.filter((r) => r.action === "login" && r.at >= t && r.at < t + HOUR);
      buckets.push({ t, ok: inHour.filter((r) => r.outcome === "ok").length, fail: inHour.filter((r) => r.outcome === "fail").length });
    }
    const fails = rows.filter((r) => r.outcome === "fail");
    return {
      scope: { self: OWNER, everyone: true, user: null },
      range: { from, to },
      logins: { bucketMs: HOUR, buckets, ok: buckets.reduce((a, b) => a + b.ok, 0), fail: fails.length },
      failedByIp: [{ ip: "203.0.113.9", count: fails.length, usernames: 2, lastAt: fails[0]!.at }],
      failedByUsername: [
        { username: "admin", known: false, count: fails.filter((r) => r.target === "admin").length, ips: 1, lastAt: fails[0]!.at },
        { username: "root", known: false, count: fails.filter((r) => r.target === "root").length, ips: 1, lastAt: fails[0]!.at },
      ],
      throttled: 4,
      activeSessions: sessions.length,
      accessDenials: 0,
      lockedUsers: [],
      disabledUsers: [],
      csrfRefusals: 0,
      unknownCallers: null,
      unknownChats: null,
      rateLimited: { since: to - 26 * HOUR, total: 0, byRule: [], byIp: [] },
      actions: ["login"],
      users: [{ ...OWNER, status: "active" }],
    };
  },
  audit: async (q) => {
    const all = world().rows.filter((r) => (!q.action || r.action === q.action) && (!q.outcome || r.outcome === q.outcome) && (!q.ip || r.ip === q.ip));
    const after = q.cursor ? all.filter((r) => Number(r.id) < Number(q.cursor)) : all;
    const limit = q.limit ?? 50;
    const items = after.slice(0, limit);
    return { items, nextCursor: after.length > limit ? items[items.length - 1]!.id : null };
  },
  sessions: async () => ({ items: world().sessions }),
  revoke: async (id) => {
    const w = world();
    w.sessions = w.sessions.filter((s) => s.id !== id);
  },
};
