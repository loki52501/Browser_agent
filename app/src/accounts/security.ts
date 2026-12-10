/**
 * /monitor/api/security: sign-ins, sessions and the audit log for the Security page. Mounted after
 * the accounts guard, which puts the session in `res.locals.signedIn` and refuses cross-origin writes.
 * The reader's role decides the scope: owner and admin see everyone (or one user with ?user=), a
 * member sees only their own. Ending a session needs a re-auth in the last 10 minutes and is audited.
 */
import express from "express";
import { isUuid, roleAtLeast, type User, type UserId } from "../model/accounts";
import type { AuditFilter, AuditScope, AccountsStore } from "../model/store/pgAccounts";
import {
  UNKNOWN_CALLER_ACTION,
  UNKNOWN_CHAT_ACTION,
  type AuditOutcome,
  type AuditPageResponse,
  type LoginBucket,
  type RateLimitSnapshot,
  type SecurityScope,
  type SecuritySummaryResponse,
  type SessionsResponse,
} from "./securityApi";
import { mayEndSession, type Accounts, type SignedIn } from "./service";

export interface SecurityApiDeps {
  accounts: Accounts;
  store: AccountsStore;
  /** The public port's 429 counts; absent where no public port runs. */
  rateLimits?: () => RateLimitSnapshot;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OUTCOMES: readonly AuditOutcome[] = ["ok", "fail", "denied"];

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function epoch(value: unknown, name: string): number | undefined {
  const s = str(value);
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new HttpError(400, `${name} must be epoch milliseconds`);
  return n;
}

interface Reader {
  signedIn: SignedIn;
  /** Owner or admin: may read everyone. */
  everyone: boolean;
  scope: AuditScope;
  view: SecurityScope;
}

export function createSecurityRouter(deps: SecurityApiDeps): express.Router {
  const { accounts, store } = deps;
  const router = express.Router();

  /** Who is asking and whose events they get. A member naming another user is refused and audited. */
  const readerOf = async (req: express.Request, res: express.Response): Promise<Reader> => {
    const signedIn = res.locals.signedIn as SignedIn | undefined;
    if (!signedIn) throw new HttpError(401, "login_required");
    const { user } = signedIn;
    const self = { id: user.id, username: user.username, role: user.role };
    const asked = str(req.query.user);
    const everyone = roleAtLeast(user.role, "admin");
    if (!everyone) {
      if (asked && asked !== user.id) {
        await accounts.audit({ action: "access", outcome: "denied", userId: user.id, target: `${req.method} ${req.originalUrl}`, ip: req.ip ?? null, detail: { needs: "admin" } });
        throw new HttpError(403, "forbidden");
      }
      return { signedIn, everyone, scope: { userId: user.id, username: user.username }, view: { self, everyone: false, user: { id: user.id, username: user.username } } };
    }
    if (!asked) return { signedIn, everyone, scope: null, view: { self, everyone: true, user: null } };
    const target = isUuid(asked) ? (await store.credentials(asked as UserId))?.user : undefined;
    if (!target) throw new HttpError(404, "no such user");
    return { signedIn, everyone, scope: { userId: target.id, username: target.username }, view: { self, everyone: false, user: { id: target.id, username: target.username } } };
  };

  const route = (method: "get" | "post", path: string, handler: (req: express.Request, res: express.Response, reader: Reader) => Promise<unknown>) =>
    router[method](path, (req, res, next) => {
      readerOf(req, res)
        .then((reader) => handler(req, res, reader))
        .then((body) => {
          if (!res.headersSent) res.json(body);
        }, next);
    });

  route("get", "/summary", async (req, _res, reader): Promise<SecuritySummaryResponse> => {
    const nowMs = accounts.now().getTime();
    const to = epoch(req.query.to, "to") ?? nowMs;
    const from = epoch(req.query.from, "from") ?? to - 7 * DAY;
    if (from >= to) throw new HttpError(400, "from must be before to");
    const bucketMs = to - from <= 8 * DAY ? HOUR : DAY;
    const filter: AuditFilter = { scope: reader.scope, from: new Date(from), to: new Date(to) };
    const now = new Date(nowMs);
    const userFilter = reader.scope?.userId ?? null;

    const [rows, byIp, byUsername, counts, sessions, actions, seen, users, locked] = await Promise.all([
      store.loginBuckets(filter, bucketMs),
      store.failedLoginsByIp(filter, 20),
      store.failedLoginsByUsername(filter, 20),
      store.auditCounts(filter),
      store.liveSessionsWithUsers(userFilter, now),
      store.auditActions(reader.scope),
      reader.everyone ? store.actionsSeen([UNKNOWN_CALLER_ACTION, UNKNOWN_CHAT_ACTION]) : Promise.resolve(new Set<string>()),
      reader.everyone ? store.listUsers() : Promise.resolve(null),
      reader.everyone ? store.lockedUsernames(now) : Promise.resolve(null),
    ]);

    const count = (match: (c: (typeof counts)[number]) => boolean) => counts.filter(match).reduce((a, c) => a + c.count, 0);
    const seenCount = (action: string) => (seen.has(action) ? count((c) => c.action === action) : null);
    const inScope = (u: { id: string; username: string }) => !reader.scope || u.id === reader.scope.userId;
    const buckets = fillBuckets(rows, from, to, bucketMs);

    return {
      scope: reader.view,
      range: { from, to },
      logins: { bucketMs, buckets, ok: buckets.reduce((a, b) => a + b.ok, 0), fail: buckets.reduce((a, b) => a + b.fail, 0) },
      failedByIp: byIp.map((r) => ({ ...r, lastAt: r.lastAt.getTime() })),
      failedByUsername: byUsername.map((r) => ({ ...r, lastAt: r.lastAt.getTime() })),
      throttled: count((c) => c.action === "login" && c.outcome === "denied" && c.reason === "throttled"),
      activeSessions: sessions.length,
      accessDenials: count((c) => c.action === "access" && c.outcome === "denied"),
      lockedUsers: locked ? locked.filter((l) => !reader.scope || l.username === reader.scope.username).map((l) => ({ username: l.username, until: l.until.getTime() })) : null,
      disabledUsers: users ? users.filter((u) => u.status === "disabled" && inScope(u)).map((u) => ({ id: u.id, username: u.username })) : null,
      csrfRefusals: reader.everyone ? count((c) => c.action === "csrf") : null,
      unknownCallers: reader.everyone ? seenCount(UNKNOWN_CALLER_ACTION) : null,
      unknownChats: reader.everyone ? seenCount(UNKNOWN_CHAT_ACTION) : null,
      rateLimited: reader.everyone ? (deps.rateLimits?.() ?? null) : null,
      actions,
      users: users ? users.map((u) => ({ id: u.id, username: u.username, role: u.role, status: u.status })) : null,
    };
  });

  route("get", "/audit", async (req, _res, reader): Promise<AuditPageResponse> => {
    const q = req.query;
    const outcome = str(q.outcome);
    if (outcome !== undefined && !(OUTCOMES as readonly string[]).includes(outcome)) throw new HttpError(400, `outcome is one of ${OUTCOMES.join(", ")}`);
    const cursor = str(q.cursor) ?? null;
    if (cursor !== null && !/^[0-9]{1,18}$/.test(cursor)) throw new HttpError(400, "bad cursor");
    const from = epoch(q.from, "from");
    const to = epoch(q.to, "to");
    const limit = Math.min(200, Math.max(1, Math.floor(epoch(q.limit, "limit") ?? 50)));
    const rows = await store.auditPage(
      {
        scope: reader.scope,
        action: str(q.action),
        outcome: outcome as AuditOutcome | undefined,
        ip: str(q.ip),
        from: from === undefined ? undefined : new Date(from),
        to: to === undefined ? undefined : new Date(to),
      },
      cursor,
      limit,
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({ ...r, at: r.at.getTime() })),
      nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    };
  });

  route("get", "/sessions", async (_req, _res, reader): Promise<SessionsResponse> => {
    const actor: User = reader.signedIn.user;
    const rows = await store.liveSessionsWithUsers(reader.scope?.userId ?? null, accounts.now());
    return {
      items: rows.map(({ session: s, username, role }) => ({
        id: s.id,
        userId: s.userId,
        username,
        role,
        ip: s.ip,
        userAgent: s.userAgent,
        createdAt: s.createdAt.getTime(),
        lastSeenAt: s.lastSeenAt.getTime(),
        idleExpiresAt: s.idleExpiresAt.getTime(),
        absoluteExpiresAt: s.absoluteExpiresAt.getTime(),
        current: s.id === reader.signedIn.session.id,
        revocable: mayEndSession(actor, { userId: s.userId, role }),
      })),
    };
  });

  route("post", "/sessions/:id/revoke", async (req, res, reader) => {
    const { signedIn } = reader;
    const sessionId = String(req.params.id);
    if (!accounts.recentlyAuthenticated(signedIn.session)) {
      await accounts.audit({ action: "session.revoke", outcome: "denied", userId: signedIn.user.id, target: sessionId, ip: req.ip ?? null, detail: { reason: "reauth_required" } });
      res.status(401).json({ error: "reauth_required", reauth: "/account/reauth" });
      return undefined;
    }
    const result = await accounts.endSession(signedIn, sessionId, { ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null });
    if (result === "not_found") throw new HttpError(404, "no such live session");
    if (result === "forbidden") throw new HttpError(403, "forbidden");
    return { revoked: sessionId, current: sessionId === signedIn.session.id };
  });

  router.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) res.status(err.status).json({ error: err.message });
    else res.status(500).json({ error: "internal error" });
  });

  return router;
}

/** One bucket per step across the range, zero where nothing happened, so the chart's time axis is even. */
function fillBuckets(rows: LoginBucket[], from: number, to: number, bucketMs: number): LoginBucket[] {
  const byT = new Map(rows.map((r) => [r.t, r]));
  const out: LoginBucket[] = [];
  for (let t = Math.floor(from / bucketMs) * bucketMs; t < to; t += bucketMs) out.push(byT.get(t) ?? { t, ok: 0, fail: 0 });
  return out;
}
