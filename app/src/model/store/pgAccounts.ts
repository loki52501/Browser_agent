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
