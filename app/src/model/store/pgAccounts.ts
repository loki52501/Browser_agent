import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { AuditEntry, Invite, InviteRole, Role, Session, User, UserId, UserStatus } from "../accounts";

type Row = QueryResultRow;

export interface UserCredentials {
  user: User;
  passwordHash: string | null;
  totpSecretEnc: string | null;
}

export interface NewSession {
  userId: UserId;
  tokenHash: string;
  ip: string | null;
  userAgent: string | null;
  now: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type AcceptInviteOutcome =
  | { kind: "ok"; user: User }
  | { kind: "invite_invalid" }
  | { kind: "username_taken" }
  | { kind: "phone_taken" };

/** Whose audit rows: one user's (their id, plus sign-ins typed against their username), or null for everyone's. */
export type AuditScope = { userId: UserId; username: string } | null;

export interface AuditFilter {
  scope: AuditScope;
  action?: string;
  outcome?: AuditEntry["outcome"];
  ip?: string;
  from?: Date;
  to?: Date;
}

export interface AuditRecord {
  id: string;
  at: Date;
  userId: UserId | null;
  username: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  outcome: AuditEntry["outcome"];
  detail: Record<string, unknown>;
}

/** A WHERE clause built from parts; `$?` in a part takes the next parameter. */
class Where {
  readonly params: unknown[] = [];
  private readonly parts: string[] = [];

  add(sql: string, ...values: unknown[]): void {
    let out = sql;
    for (const value of values) {
      this.params.push(value);
      out = out.replace("$?", `$${this.params.length}`);
    }
    this.parts.push(out);
  }

  sql(): string {
    return this.parts.length ? `WHERE ${this.parts.join(" AND ")}` : "";
  }
}

function auditWhere(filter: AuditFilter): Where {
  const where = new Where();
  if (filter.scope) {
    where.add(`(a.user_id = $? OR (a.user_id IS NULL AND a.action = 'login' AND a.target = $?))`, filter.scope.userId, filter.scope.username);
  }
  if (filter.action) where.add(`a.action = $?`, filter.action);
  if (filter.outcome) where.add(`a.outcome = $?`, filter.outcome);
  if (filter.ip) where.add(`a.ip = $?`, filter.ip);
  if (filter.from) where.add(`a.at >= $?`, filter.from);
  if (filter.to) where.add(`a.at < $?`, filter.to);
  return where;
}

function mapUser(row: Row): User {
  return {
    id: row.id as UserId,
    username: String(row.username),
    phone: row.phone_e164 ?? null,
    phoneVerifiedAt: row.phone_verified_at ?? null,
    role: row.role as Role,
    status: row.status as UserStatus,
    hasTotp: row.totp_secret_enc !== null,
    createdAt: row.created_at,
  };
}

function mapSession(row: Row): Session {
  return {
    id: String(row.id),
    userId: row.user_id as UserId,
    reauthAt: row.reauth_at,
    ip: row.ip ?? null,
    userAgent: row.user_agent ?? null,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    idleExpiresAt: row.idle_expires_at,
    absoluteExpiresAt: row.absolute_expires_at,
  };
}

function uniqueViolation(err: unknown): string | null {
  const e = err as { code?: string; constraint?: string };
  return e.code === "23505" ? (e.constraint ?? "") : null;
}

/** Users, invites, sessions, the login throttle and the audit log (migration 009). Every time comes from the caller. */
export class AccountsStore {
  constructor(private readonly pool: Pool) {}

  async findByUsername(username: string): Promise<UserCredentials | null> {
    const { rows } = await this.pool.query(`SELECT * FROM users WHERE username = $1`, [username]);
    return rows[0] ? { user: mapUser(rows[0]), passwordHash: rows[0].password_hash, totpSecretEnc: rows[0].totp_secret_enc } : null;
  }

  async credentials(id: UserId): Promise<UserCredentials | null> {
    const { rows } = await this.pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
    return rows[0] ? { user: mapUser(rows[0]), passwordHash: rows[0].password_hash, totpSecretEnc: rows[0].totp_secret_enc } : null;
  }

  async owner(): Promise<UserCredentials | null> {
    const { rows } = await this.pool.query(`SELECT * FROM users WHERE role = 'owner'`);
    return rows[0] ? { user: mapUser(rows[0]), passwordHash: rows[0].password_hash, totpSecretEnc: rows[0].totp_secret_enc } : null;
  }

  async listUsers(): Promise<User[]> {
    const { rows } = await this.pool.query(`SELECT * FROM users ORDER BY created_at`);
    return rows.map(mapUser);
  }

  /** Brings the owner row to the given credentials; fields passed as undefined are left as they are. */
  async updateOwner(input: { username?: string; phone?: string; passwordHash?: string; totpSecretEnc?: string }): Promise<User> {
    const { rows } = await this.pool.query(
      `UPDATE users SET
         username = COALESCE($1, username),
         phone_e164 = COALESCE($2, phone_e164),
         password_hash = COALESCE($3, password_hash),
         totp_secret_enc = COALESCE($4, totp_secret_enc),
         status = CASE WHEN COALESCE($3, password_hash) IS NOT NULL AND COALESCE($2, phone_e164) IS NOT NULL
                       THEN 'active' ELSE status END,
         updated_at = now()
       WHERE role = 'owner'
       RETURNING *`,
      [input.username ?? null, input.phone ?? null, input.passwordHash ?? null, input.totpSecretEnc ?? null],
    );
    return mapUser(rows[0]);
  }

  async setPassword(id: UserId, passwordHash: string): Promise<void> {
    await this.pool.query(`UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1`, [id, passwordHash]);
  }

  async setTotp(id: UserId, totpSecretEnc: string | null): Promise<void> {
    await this.pool.query(`UPDATE users SET totp_secret_enc = $2, updated_at = now() WHERE id = $1`, [id, totpSecretEnc]);
  }

  /** A new number is unverified until it is checked. Returns false when another user has it. */
  async setPhone(id: UserId, phone: string): Promise<boolean> {
    try {
      await this.pool.query(
        `UPDATE users SET phone_e164 = $2,
           phone_verified_at = CASE WHEN phone_e164 = $2 THEN phone_verified_at END,
           updated_at = now()
         WHERE id = $1`,
        [id, phone],
      );
      return true;
    } catch (err) {
      if (uniqueViolation(err) !== null) return false;
      throw err;
    }
  }

  async setRole(id: UserId, role: Role): Promise<void> {
    await this.pool.query(`UPDATE users SET role = $2, updated_at = now() WHERE id = $1`, [id, role]);
  }

  async setStatus(id: UserId, status: UserStatus): Promise<void> {
    await this.pool.query(`UPDATE users SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
  }

  async createInvite(input: { tokenHash: string; role: InviteRole; phone: string; createdBy: UserId; expiresAt: Date }): Promise<Invite> {
    const { rows } = await this.pool.query(
      `INSERT INTO invites (token_hash, role, phone_e164, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [input.tokenHash, input.role, input.phone, input.createdBy, input.expiresAt],
    );
    return { id: rows[0].id, role: rows[0].role, phone: rows[0].phone_e164, expiresAt: rows[0].expires_at };
  }

  async openInvite(tokenHash: string, now: Date): Promise<Invite | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM invites WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2`,
      [tokenHash, now],
    );
    return rows[0] ? { id: rows[0].id, role: rows[0].role, phone: rows[0].phone_e164, expiresAt: rows[0].expires_at } : null;
  }

  /** Uses the invite and creates its user in one transaction, so an invite makes at most one account. */
  async acceptInvite(input: {
    tokenHash: string;
    username: string;
    passwordHash: string;
    totpSecretEnc: string | null;
    now: Date;
  }): Promise<AcceptInviteOutcome> {
    try {
      return await this.transaction(async (client): Promise<AcceptInviteOutcome> => {
        const { rows: invites } = await client.query(
          `UPDATE invites SET used_at = $2
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
           RETURNING *`,
          [input.tokenHash, input.now],
        );
        const invite = invites[0];
        if (!invite) return { kind: "invite_invalid" };
        const { rows } = await client.query(
          `INSERT INTO users (username, phone_e164, password_hash, role, status, totp_secret_enc)
           VALUES ($1, $2, $3, $4, 'active', $5) RETURNING *`,
          [input.username, invite.phone_e164, input.passwordHash, invite.role, input.totpSecretEnc],
        );
        return { kind: "ok", user: mapUser(rows[0]) };
      });
    } catch (err) {
      const constraint = uniqueViolation(err);
      if (constraint === null) throw err;
      return constraint.includes("phone") ? { kind: "phone_taken" } : { kind: "username_taken" };
    }
  }

  async createSession(input: NewSession): Promise<Session> {
    const { rows } = await this.pool.query(
      `INSERT INTO sessions (user_id, token_hash, reauth_at, ip, user_agent, created_at, last_seen_at,
                             idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, $4, $5, $3, $3, $6, $7) RETURNING *`,
      [input.userId, input.tokenHash, input.now, input.ip, input.userAgent, input.idleExpiresAt, input.absoluteExpiresAt],
    );
    return mapSession(rows[0]);
  }

  /** The live session for this token and its active user, or null when it is unknown, revoked, expired or its user is not active. */
  async liveSession(tokenHash: string, now: Date): Promise<{ session: Session; user: User } | null> {
    const { rows } = await this.pool.query(
      `SELECT s.*, u.username, u.phone_e164, u.phone_verified_at, u.role, u.status, u.totp_secret_enc,
              u.created_at AS user_created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.revoked_at IS NULL
         AND s.idle_expires_at > $2 AND s.absolute_expires_at > $2 AND u.status = 'active'`,
      [tokenHash, now],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      session: mapSession(row),
      user: mapUser({ ...row, id: row.user_id, created_at: row.user_created_at }),
    };
  }

  async touchSession(id: string, now: Date, idleExpiresAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE sessions SET last_seen_at = $2, idle_expires_at = LEAST($3, absolute_expires_at) WHERE id = $1`,
      [id, now, idleExpiresAt],
    );
  }

  async markReauth(id: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE sessions SET reauth_at = $2 WHERE id = $1`, [id, now]);
  }

  async listLiveSessions(userId: UserId, now: Date): Promise<Session[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND idle_expires_at > $2 AND absolute_expires_at > $2
       ORDER BY last_seen_at DESC`,
      [userId, now],
    );
    return rows.map(mapSession);
  }

  async revokeSessionByToken(tokenHash: string, now: Date): Promise<void> {
    await this.pool.query(`UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL`, [tokenHash, now]);
  }

  /** Revokes one of this user's sessions; false when it is not theirs or already ended. */
  async revokeSession(userId: UserId, sessionId: string, now: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE sessions SET revoked_at = $3 WHERE id = $2 AND user_id = $1 AND revoked_at IS NULL`,
      [userId, sessionId, now],
    );
    return (rowCount ?? 0) > 0;
  }

  async revokeAllSessions(userId: UserId, now: Date): Promise<number> {
    const { rowCount } = await this.pool.query(
      `UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId, now],
    );
    return rowCount ?? 0;
  }

  /** The latest time any of these buckets allows the next attempt, if it is after `now`. */
  async throttledUntil(keys: string[], now: Date): Promise<Date | null> {
    const { rows } = await this.pool.query(
      `SELECT max(next_at) AS until FROM login_throttle WHERE key = ANY($1) AND next_at > $2`,
      [keys, now],
    );
    return rows[0]?.until ?? null;
  }

  /** Counts a failure in the bucket and returns the failures in its current streak. A bucket quiet for `quietMs` starts over. */
  async recordFailure(key: string, now: Date, quietMs: number): Promise<number> {
    const quietSince = new Date(now.getTime() - quietMs);
    const { rows } = await this.pool.query(
      `INSERT INTO login_throttle (key, window_start, count, next_at) VALUES ($1, $2, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         window_start = CASE WHEN login_throttle.next_at <= $3 THEN $2 ELSE login_throttle.window_start END,
         count = CASE WHEN login_throttle.next_at <= $3 THEN 1 ELSE login_throttle.count + 1 END,
         next_at = GREATEST(login_throttle.next_at, $2)
       RETURNING count`,
      [key, now, quietSince],
    );
    return Number(rows[0].count);
  }

  async delayBucket(key: string, nextAt: Date): Promise<void> {
    await this.pool.query(`UPDATE login_throttle SET next_at = $2 WHERE key = $1`, [key, nextAt]);
  }

  async clearBucket(key: string): Promise<void> {
    await this.pool.query(`DELETE FROM login_throttle WHERE key = $1`, [key]);
  }

  async audit(entry: AuditEntry, now: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_log (at, user_id, action, target, ip, outcome, detail_json) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [now, entry.userId ?? null, entry.action, entry.target ?? null, entry.ip ?? null, entry.outcome, JSON.stringify(entry.detail ?? {})],
    );
  }

  /** Audit rows newest first, `id < cursor`, and one past the limit so the caller knows a next page exists. */
  async auditPage(filter: AuditFilter, cursor: string | null, limit: number): Promise<AuditRecord[]> {
    const where = auditWhere(filter);
    if (cursor) where.add(`a.id < $?`, cursor);
    const { rows } = await this.pool.query(
      `SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
       ${where.sql()} ORDER BY a.id DESC LIMIT ${Math.floor(limit) + 1}`,
      where.params,
    );
    return rows.map((r) => ({
      id: String(r.id),
      at: r.at,
      userId: r.user_id ?? null,
      username: r.username ?? null,
      action: r.action,
      target: r.target ?? null,
      ip: r.ip ?? null,
      outcome: r.outcome,
      detail: r.detail_json ?? {},
    }));
  }

  /** Sign-ins per time bucket (`bucketMs` from the epoch), split ok and fail. */
  async loginBuckets(filter: AuditFilter, bucketMs: number): Promise<Array<{ t: number; ok: number; fail: number }>> {
    const where = auditWhere({ ...filter, action: "login" });
    const bucket = Math.floor(bucketMs);
    const { rows } = await this.pool.query(
      `SELECT floor(extract(epoch FROM a.at) * 1000 / ${bucket}) * ${bucket} AS t,
              count(*) FILTER (WHERE a.outcome = 'ok') AS ok,
              count(*) FILTER (WHERE a.outcome = 'fail') AS fail
       FROM audit_log a ${where.sql()} GROUP BY 1 ORDER BY 1`,
      where.params,
    );
    return rows.map((r) => ({ t: Number(r.t), ok: Number(r.ok), fail: Number(r.fail) }));
  }

  /** Failed sign-ins grouped by the IP they came from. */
  async failedLoginsByIp(filter: AuditFilter, limit: number): Promise<Array<{ ip: string; count: number; usernames: number; lastAt: Date }>> {
    const where = auditWhere({ ...filter, action: "login", outcome: "fail" });
    const { rows } = await this.pool.query(
      `SELECT coalesce(a.ip, 'unknown') AS ip, count(*) AS count, count(DISTINCT a.target) AS usernames, max(a.at) AS last_at
       FROM audit_log a ${where.sql()} GROUP BY 1 ORDER BY count DESC, last_at DESC LIMIT ${Math.floor(limit)}`,
      where.params,
    );
    return rows.map((r) => ({ ip: r.ip, count: Number(r.count), usernames: Number(r.usernames), lastAt: r.last_at }));
  }

  /** Failed sign-ins grouped by the username typed, and whether an account has it. */
  async failedLoginsByUsername(
    filter: AuditFilter,
    limit: number,
  ): Promise<Array<{ username: string; known: boolean; count: number; ips: number; lastAt: Date }>> {
    const where = auditWhere({ ...filter, action: "login", outcome: "fail" });
    const { rows } = await this.pool.query(
      `SELECT coalesce(a.target, '') AS username, bool_or(EXISTS (SELECT 1 FROM users k WHERE k.username = a.target)) AS known,
              count(*) AS count, count(DISTINCT a.ip) AS ips, max(a.at) AS last_at
       FROM audit_log a ${where.sql()} GROUP BY 1 ORDER BY count DESC, last_at DESC LIMIT ${Math.floor(limit)}`,
      where.params,
    );
    return rows.map((r) => ({ username: r.username, known: Boolean(r.known), count: Number(r.count), ips: Number(r.ips), lastAt: r.last_at }));
  }

  /** Row counts per action, outcome and `detail.reason`, for the summary tiles. */
  async auditCounts(filter: AuditFilter): Promise<Array<{ action: string; outcome: string; reason: string | null; count: number }>> {
    const where = auditWhere(filter);
    const { rows } = await this.pool.query(
      `SELECT a.action, a.outcome, a.detail_json->>'reason' AS reason, count(*) AS count
       FROM audit_log a ${where.sql()} GROUP BY 1, 2, 3`,
      where.params,
    );
    return rows.map((r) => ({ action: r.action, outcome: r.outcome, reason: r.reason ?? null, count: Number(r.count) }));
  }

  /** Which of these actions have ever been written, by anyone. */
  async actionsSeen(actions: string[]): Promise<Set<string>> {
    const { rows } = await this.pool.query(`SELECT DISTINCT action FROM audit_log WHERE action = ANY($1)`, [actions]);
    return new Set(rows.map((r) => String(r.action)));
  }

  /** Every action in this scope, any time. */
  async auditActions(scope: AuditScope): Promise<string[]> {
    const where = auditWhere({ scope });
    const { rows } = await this.pool.query(`SELECT DISTINCT a.action FROM audit_log a ${where.sql()} ORDER BY 1`, where.params);
    return rows.map((r) => String(r.action));
  }

  /** Usernames whose sign-in bucket is backing off right now. */
  async lockedUsernames(now: Date): Promise<Array<{ username: string; until: Date }>> {
    const { rows } = await this.pool.query(
      `SELECT substr(key, 6) AS username, next_at FROM login_throttle WHERE key LIKE 'user:%' AND next_at > $1 ORDER BY next_at DESC`,
      [now],
    );
    return rows.map((r) => ({ username: r.username, until: r.next_at }));
  }

  /** Live sessions with their user, one user's or (null) everyone's. */
  async liveSessionsWithUsers(userId: UserId | null, now: Date): Promise<Array<{ session: Session; username: string; role: Role }>> {
    const { rows } = await this.pool.query(
      `SELECT s.*, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.revoked_at IS NULL AND s.idle_expires_at > $1 AND s.absolute_expires_at > $1
         AND u.status = 'active' AND ($2::uuid IS NULL OR s.user_id = $2)
       ORDER BY s.last_seen_at DESC`,
      [now, userId],
    );
    return rows.map((r) => ({ session: mapSession(r), username: r.username, role: r.role as Role }));
  }

  /** Whose live session this is, or null when it is unknown or already ended. */
  async liveSessionHolder(sessionId: string, now: Date): Promise<{ userId: UserId; role: Role } | null> {
    const { rows } = await this.pool.query(
      `SELECT s.user_id, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 AND s.revoked_at IS NULL AND s.idle_expires_at > $2 AND s.absolute_expires_at > $2`,
      [sessionId, now],
    );
    return rows[0] ? { userId: rows[0].user_id as UserId, role: rows[0].role as Role } : null;
  }

  private async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}
