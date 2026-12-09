/**
 * Shapes of /monitor/api/security, the Security page's read API. Times are epoch ms. Owners and
 * admins read everyone's events (or one user's with ?user=); a member reads only their own: rows
 * with their user id, and failed or throttled sign-ins typed against their username.
 */
import type { Role } from "../model/accounts";

export type AuditOutcome = "ok" | "fail" | "denied";

/** Audit actions the channels write for strangers (P4). Their tiles show once a row exists. */
export const UNKNOWN_CALLER_ACTION = "caller.unknown";
export const UNKNOWN_CHAT_ACTION = "telegram.unknown_chat";

export interface SecurityScope {
  /** The signed-in user. */
  self: { id: string; username: string; role: Role };
  /** True when the reader sees everyone (owner or admin, no user filter). */
  everyone: boolean;
  /** The user the numbers are about, when not everyone. */
  user: { id: string; username: string } | null;
}

export interface LoginBucket {
  t: number;
  ok: number;
  fail: number;
}

export interface FailedByIp {
  ip: string;
  count: number;
  usernames: number;
  lastAt: number;
}

export interface FailedByUsername {
  username: string;
  /** False when no account has this username: someone guessing. */
  known: boolean;
  count: number;
  ips: number;
  lastAt: number;
}

export interface RateLimitSnapshot {
  since: number;
  total: number;
  byRule: Array<{ rule: string; count: number }>;
  byIp: Array<{ ip: string; count: number }>;
}

export interface SecuritySummaryResponse {
  scope: SecurityScope;
  range: { from: number; to: number };
  logins: { bucketMs: number; buckets: LoginBucket[]; ok: number; fail: number };
  failedByIp: FailedByIp[];
  failedByUsername: FailedByUsername[];
  /** Sign-ins refused because a bucket was backing off. */
  throttled: number;
  activeSessions: number;
  accessDenials: number;
  /** Everything below is about everyone, so a member gets null. */
  lockedUsers: Array<{ username: string; until: number }> | null;
  disabledUsers: Array<{ id: string; username: string }> | null;
  csrfRefusals: number | null;
  /** Null until the first such row exists, so a tile does not claim zero for a check that is not wired yet. */
  unknownCallers: number | null;
  unknownChats: number | null;
  /** 429s from the public port's per-IP guard since this process started. */
  rateLimited: RateLimitSnapshot | null;
  /** Every action in scope, for the audit log's filter. */
  actions: string[];
  /** Users the reader may filter by (owner and admin only). */
  users: Array<{ id: string; username: string; role: Role; status: string }> | null;
}

export interface AuditRow {
  id: string;
  at: number;
  userId: string | null;
  username: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  outcome: AuditOutcome;
  detail: Record<string, unknown>;
}

export interface AuditPageResponse {
  items: AuditRow[];
  nextCursor: string | null;
}

export interface SessionRow {
  id: string;
  userId: string;
  username: string;
  role: Role;
  ip: string | null;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
  idleExpiresAt: number;
  absoluteExpiresAt: number;
  /** The session making this request. */
  current: boolean;
  /** The reader may end it: their own, or a user their role manages. */
  revocable: boolean;
}

export interface SessionsResponse {
  items: SessionRow[];
}

export interface AuditQuery {
  user?: string;
  action?: string;
  outcome?: AuditOutcome;
  ip?: string;
  from?: number;
  to?: number;
  cursor?: string;
  limit?: number;
}
