import type { Pool, PoolClient, QueryResultRow } from "pg";
import type { AuditEntry, Invite, InviteRole, Role, Session, User, UserId, UserReach, UserStatus } from "../accounts";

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
    telegramChatId: row.telegram_chat_id == null ? null : String(row.telegram_chat_id),
    email: row.email ?? null,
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
              u.telegram_chat_id, u.created_at AS user_created_at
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

  /** The active user who linked this Telegram chat. */
  async userByTelegramChat(chatId: string): Promise<User | null> {
    if (!/^-?\d{1,19}$/.test(chatId)) return null;
    const { rows } = await this.pool.query(`SELECT * FROM users WHERE telegram_chat_id = $1 AND status = 'active'`, [chatId]);
    return rows[0] ? mapUser(rows[0]) : null;
  }

  /** The active user whose verified phone this is. An unverified number names no one. */
  async userByVerifiedPhone(phone: string): Promise<User | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM users WHERE phone_e164 = $1 AND phone_verified_at IS NOT NULL AND status = 'active'`,
      [phone],
    );
    return rows[0] ? mapUser(rows[0]) : null;
  }

  async reachOf(userId: UserId): Promise<UserReach> {
    const { rows } = await this.pool.query(
      `SELECT telegram_chat_id, CASE WHEN phone_verified_at IS NOT NULL THEN phone_e164 END AS phone, email
       FROM users WHERE id = $1 AND status = 'active'`,
      [userId],
    );
    return {
      telegramChatId: rows[0]?.telegram_chat_id == null ? null : String(rows[0].telegram_chat_id),
      phone: rows[0]?.phone ?? null,
      email: rows[0]?.email ?? null,
    };
  }

  /**
   * Records a phone check unless this user, or anyone, already had `limit` calls to this number
   * since `windowStart`. The user's row is locked meanwhile, so two clicks cannot both pass the count.
   */
  async openPhoneCheck(input: {
    userId: UserId;
    phone: string;
    codeHash: string;
    now: Date;
    expiresAt: Date;
    windowStart: Date;
    limit: number;
  }): Promise<{ kind: "ok"; id: string } | { kind: "throttled"; retryAt: Date }> {
    return this.transaction(async (client) => {
      await client.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [input.userId]);
      const { rows: recent } = await client.query(
        `SELECT created_at, user_id = $1 AS mine, phone_e164 = $2 AS same_number FROM phone_checks
         WHERE (user_id = $1 OR phone_e164 = $2) AND created_at > $3 ORDER BY created_at`,
        [input.userId, input.phone, input.windowStart],
      );
      for (const key of ["mine", "same_number"] as const) {
        const hits = recent.filter((r) => r[key]);
        if (hits.length >= input.limit) {
          const oldest: Date = hits[hits.length - input.limit].created_at;
          return { kind: "throttled", retryAt: new Date(oldest.getTime() + (input.now.getTime() - input.windowStart.getTime())) };
        }
      }
      const { rows } = await client.query(
        `INSERT INTO phone_checks (user_id, phone_e164, code_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [input.userId, input.phone, input.codeHash, input.expiresAt, input.now],
      );
      return { kind: "ok", id: String(rows[0].id) };
    });
  }

  async setPhoneCheckCall(id: string, vapiCallId: string): Promise<void> {
    await this.pool.query(`UPDATE phone_checks SET vapi_call_id = $2 WHERE id = $1`, [id, vapiCallId]);
  }

  /** True when this Vapi call is one the app placed to read a code. */
  async isPhoneCheckCall(vapiCallId: string): Promise<boolean> {
    const { rows } = await this.pool.query(`SELECT 1 FROM phone_checks WHERE vapi_call_id = $1`, [vapiCallId]);
    return rows.length > 0;
  }

  /** The user's newest check that is unused and unexpired, for the number they have now. */
  async openPhoneCheckFor(userId: UserId, now: Date): Promise<{ id: string; phone: string; codeHash: string; attempts: number } | null> {
    const { rows } = await this.pool.query(
      `SELECT c.id, c.phone_e164, c.code_hash, c.attempts FROM phone_checks c JOIN users u ON u.id = c.user_id
       WHERE c.user_id = $1 AND c.used_at IS NULL AND c.expires_at > $2 AND c.phone_e164 = u.phone_e164
       ORDER BY c.created_at DESC LIMIT 1`,
      [userId, now],
    );
    const r = rows[0];
    return r ? { id: String(r.id), phone: r.phone_e164, codeHash: r.code_hash, attempts: Number(r.attempts) } : null;
  }

  /** Counts one try at a check's code; false once `max` tries were spent. */
  async spendPhoneCheckAttempt(id: string, max: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE phone_checks SET attempts = attempts + 1 WHERE id = $1 AND attempts < $2 AND used_at IS NULL`,
      [id, max],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Uses the check and marks the phone verified, if the user still has that number. */
  async confirmPhoneCheck(id: string, userId: UserId, phone: string, now: Date): Promise<boolean> {
    return this.transaction(async (client) => {
      const used = await client.query(`UPDATE phone_checks SET used_at = $2 WHERE id = $1 AND used_at IS NULL`, [id, now]);
      if (!used.rowCount) return false;
      const verified = await client.query(
        `UPDATE users SET phone_verified_at = $3, updated_at = now() WHERE id = $1 AND phone_e164 = $2`,
        [userId, phone, now],
      );
      return (verified.rowCount ?? 0) > 0;
    });
  }

  async createTelegramCode(userId: UserId, codeHash: string, expiresAt: Date, now: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO telegram_link_codes (user_id, code_hash, expires_at, created_at) VALUES ($1, $2, $3, $4)`,
      [userId, codeHash, expiresAt, now],
    );
  }

  /**
   * Links the chat to the active user whose unused, unexpired code this is, using the code. A chat
   * linked to someone else stays theirs: nothing changes and the code stays usable.
   */
  async useTelegramCode(
    codeHash: string,
    chatId: string,
    now: Date,
  ): Promise<{ kind: "linked"; userId: UserId; previousChatId: string | null } | { kind: "already_linked"; userId: UserId } | { kind: "invalid" } | { kind: "chat_taken"; userId: UserId }> {
    return this.transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT c.id, c.user_id, u.telegram_chat_id FROM telegram_link_codes c JOIN users u ON u.id = c.user_id
         WHERE c.code_hash = $1 AND c.used_at IS NULL AND c.expires_at > $2 AND u.status = 'active'
         FOR UPDATE OF c`,
        [codeHash, now],
      );
      const code = rows[0];
      if (!code) return { kind: "invalid" };
      const userId = code.user_id as UserId;
      const holder = await client.query(`SELECT id FROM users WHERE telegram_chat_id = $1`, [chatId]);
      if (holder.rows[0] && holder.rows[0].id !== userId) return { kind: "chat_taken", userId };
      await client.query(`UPDATE telegram_link_codes SET used_at = $2, chat_id = $3 WHERE id = $1`, [code.id, now, chatId]);
      if (holder.rows[0]) return { kind: "already_linked", userId };
      await client.query(`UPDATE users SET telegram_chat_id = $2, updated_at = now() WHERE id = $1`, [userId, chatId]);
      return { kind: "linked", userId, previousChatId: code.telegram_chat_id == null ? null : String(code.telegram_chat_id) };
    });
  }

  async unlinkTelegram(userId: UserId): Promise<string | null> {
    const { rows } = await this.pool.query(
      `UPDATE users u SET telegram_chat_id = NULL, updated_at = now() FROM users old
       WHERE u.id = $1 AND old.id = u.id AND u.telegram_chat_id IS NOT NULL RETURNING old.telegram_chat_id`,
      [userId],
    );
    return rows[0] ? String(rows[0].telegram_chat_id) : null;
  }

  /**
   * Starts an email change: cancels the one waiting, if any, and records this one. Refused when
   * another user has the address, or the user started `limit` changes since `windowStart`. The
   * user's row is locked meanwhile, so two requests cannot both pass the count.
   */
  async openEmailChange(input: {
    userId: UserId;
    email: string;
    tokenHash: string;
    now: Date;
    expiresAt: Date;
    windowStart: Date;
    limit: number;
  }): Promise<{ kind: "ok" } | { kind: "taken" } | { kind: "throttled"; retryAt: Date }> {
    return this.transaction(async (client) => {
      await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [input.userId]);
      const taken = await client.query(`SELECT 1 FROM users WHERE email = $1 AND id <> $2`, [input.email, input.userId]);
      if (taken.rows[0]) return { kind: "taken" };
      const recent = await client.query<{ created_at: Date }>(
        `SELECT created_at FROM email_changes WHERE user_id = $1 AND created_at > $2 ORDER BY created_at`,
        [input.userId, input.windowStart],
      );
      if (recent.rows.length >= input.limit) {
        const oldest = recent.rows[recent.rows.length - input.limit].created_at;
        return { kind: "throttled", retryAt: new Date(oldest.getTime() + (input.now.getTime() - input.windowStart.getTime())) };
      }
      await client.query(
        `UPDATE email_changes SET cancelled_at = $2 WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL`,
        [input.userId, input.now],
      );
      await client.query(
        `INSERT INTO email_changes (user_id, email, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)`,
        [input.userId, input.email, input.tokenHash, input.expiresAt, input.now],
      );
      return { kind: "ok" };
    });
  }

  /** The change waiting for its link, unexpired, or null. */
  async waitingEmailChange(userId: UserId, now: Date): Promise<{ email: string; expiresAt: Date } | null> {
    const { rows } = await this.pool.query(
      `SELECT email, expires_at FROM email_changes
       WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > $2`,
      [userId, now],
    );
    return rows[0] ? { email: String(rows[0].email), expiresAt: rows[0].expires_at } : null;
  }

  /** Uses a waiting change's link: the address becomes the active user's, unless someone else confirmed it first. */
  async useEmailChange(
    tokenHash: string,
    now: Date,
  ): Promise<{ kind: "ok"; userId: UserId; email: string } | { kind: "invalid" } | { kind: "taken"; userId: UserId }> {
    return this.transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT c.id, c.user_id, c.email FROM email_changes c JOIN users u ON u.id = c.user_id
         WHERE c.token_hash = $1 AND c.used_at IS NULL AND c.cancelled_at IS NULL AND c.expires_at > $2 AND u.status = 'active'
         FOR UPDATE OF c`,
        [tokenHash, now],
      );
      const change = rows[0];
      if (!change) return { kind: "invalid" };
      const userId = change.user_id as UserId;
      const taken = await client.query(`SELECT 1 FROM users WHERE email = $1 AND id <> $2`, [change.email, userId]);
      if (taken.rows[0]) return { kind: "taken", userId };
      await client.query(`UPDATE email_changes SET used_at = $2 WHERE id = $1`, [change.id, now]);
      await client.query(`UPDATE users SET email = $2, email_verified_at = $3, updated_at = now() WHERE id = $1`, [userId, change.email, now]);
      return { kind: "ok", userId, email: String(change.email) };
    });
  }

  /** Removes the user's address and any change waiting. Returns the address removed, or null. */
  async removeEmail(userId: UserId, now: Date): Promise<string | null> {
    return this.transaction(async (client) => {
      await client.query(`UPDATE email_changes SET cancelled_at = $2 WHERE user_id = $1 AND used_at IS NULL AND cancelled_at IS NULL`, [userId, now]);
      const { rows } = await client.query(
        `UPDATE users u SET email = NULL, email_verified_at = NULL, updated_at = now() FROM users old
         WHERE u.id = $1 AND old.id = u.id AND u.email IS NOT NULL RETURNING old.email`,
        [userId],
      );
      return rows[0] ? String(rows[0].email) : null;
    });
  }

  /** Links the chat to the owner when the owner has none and no one else has it. True when it linked. */
  async linkOwnerChat(chatId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE users SET telegram_chat_id = $1, updated_at = now()
       WHERE role = 'owner' AND telegram_chat_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM users WHERE telegram_chat_id = $1)`,
      [chatId],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Marks the owner's phone verified when it is this number and is not verified yet. True when it did. */
  async verifyOwnerPhone(phone: string, now: Date): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE users SET phone_verified_at = $2, updated_at = now()
       WHERE role = 'owner' AND phone_e164 = $1 AND phone_verified_at IS NULL`,
      [phone, now],
    );
    return (rowCount ?? 0) > 0;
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
