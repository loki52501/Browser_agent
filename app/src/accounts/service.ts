import { randomBytes } from "node:crypto";
import {
  buildOtpAuthUrl,
  decryptSecret,
  encryptSecret,
  generateTotpSecretBase32,
  hashPasscode,
  hashToken,
  verifyPasscodeHash,
  verifyTotpCode,
} from "../auth/crypto";
import {
  AccountInputError,
  backoffSeconds,
  INVITE_TTL_MS,
  isUuid,
  normalizeUsername,
  parseInviteRole,
  parseNewPassword,
  parsePhone,
  parseUsername,
  REAUTH_WINDOW_MS,
  roleAtLeast,
  SESSION_ABSOLUTE_MS,
  SESSION_IDLE_MS,
  SESSION_TOUCH_MS,
  THROTTLE_FREE,
  THROTTLE_QUIET_MS,
  throttleKey,
  totpRequired,
  type AuditEntry,
  type Invite,
  type InviteVia,
  type Role,
  type Session,
  type User,
  type UserId,
} from "../model/accounts";
import type { AccountsStore } from "../model/store/pgAccounts";

/** Where a request came from, for sessions, throttling and the audit log. */
export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface SignedIn {
  user: User;
  session: Session;
}

export type LoginResult =
  | { kind: "ok"; token: string; user: User }
  | { kind: "invalid" }
  | { kind: "totp_required" }
  | { kind: "throttled"; retryAfterSeconds: number };

export type CheckResult = { kind: "ok" } | { kind: "invalid" } | { kind: "throttled"; retryAfterSeconds: number };

export type AcceptInviteResult =
  | { kind: "ok"; token: string; user: User }
  | { kind: "invite_invalid" }
  | { kind: "username_taken" }
  | { kind: "phone_taken" }
  | { kind: "totp_invalid" };

export type ManageResult = { kind: "ok"; user: User } | { kind: "not_found" } | { kind: "forbidden"; reason: string };

export interface TotpEnrollment {
  secret: string;
  otpauthUrl: string;
}

export interface AccountsOptions {
  store: AccountsStore;
  encryptionKey: string;
  now?: () => Date;
}

let dummyHash: Promise<string> | undefined;

/** Hashed once, so a login for a username that does not exist costs one argon2 verify like any other. */
function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPasscode(randomBytes(16).toString("hex"));
  return dummyHash;
}

/** Who may change whom: the owner manages admins and members, an admin manages members. */
function canManage(actor: Role, target: Role): boolean {
  return actor === "owner" ? target !== "owner" : actor === "admin" && target === "member";
}

/** Anyone may end their own sessions; the owner and admins also those of the users they manage. */
export function mayEndSession(actor: User, holder: { userId: UserId; role: Role }): boolean {
  return holder.userId === actor.id || canManage(actor.role, holder.role);
}

/** Only the owner hands out admin. */
function canGrant(actor: Role, role: Role): boolean {
  return role === "member" ? roleAtLeast(actor, "admin") : role === "admin" && actor === "owner";
}

/** Login, sessions, step-up checks, invites and account changes; every outcome that matters goes to the audit log. */
export class Accounts {
  private readonly store: AccountsStore;
  private readonly encryptionKey: string;
  readonly now: () => Date;

  constructor(options: AccountsOptions) {
    this.store = options.store;
    this.encryptionKey = options.encryptionKey;
    this.now = options.now ?? (() => new Date());
  }

  async audit(entry: AuditEntry): Promise<void> {
    await this.store.audit(entry, this.now());
  }

  /**
   * The same `invalid` for an unknown username, a wrong password and a wrong code. Unknown usernames
   * verify against a dummy hash and back off in their own bucket, so neither timing nor throttling tells them apart.
   */
  async login(
    input: { username: string; password: string; totpCode?: string; replacesToken?: string | null },
    meta: RequestMeta,
  ): Promise<LoginResult> {
    const username = normalizeUsername(input.username);
    const keys = this.throttleKeys(username, meta);
    const throttled = await this.throttled(keys);
    if (throttled) {
      await this.audit({ action: "login", outcome: "denied", target: username, ip: meta.ip, detail: { reason: "throttled" } });
      return throttled;
    }

    const found = await this.store.findByUsername(username);
    const account = found && found.user.status === "active" && found.passwordHash ? found : null;
    const passwordOk = await verifyPasscodeHash(account?.passwordHash ?? (await dummyPasswordHash()), input.password);
    if (!account || !passwordOk) {
      await this.fail(keys, { action: "login", userId: account?.user.id, target: username, ip: meta.ip, detail: { reason: "credentials" } });
      return { kind: "invalid" };
    }

    if (account.totpSecretEnc) {
      if (!input.totpCode?.trim()) return { kind: "totp_required" };
      if (!this.totpMatches(account.totpSecretEnc, input.totpCode)) {
        await this.fail(keys, { action: "login", userId: account.user.id, target: username, ip: meta.ip, detail: { reason: "totp" } });
        return { kind: "invalid" };
      }
    }

    await this.store.clearBucket(keys.user);
    const token = await this.startSession(account.user.id, meta, input.replacesToken ?? null);
    await this.audit({ action: "login", outcome: "ok", userId: account.user.id, target: username, ip: meta.ip });
    return { kind: "ok", token, user: account.user };
  }

  async logout(token: string, meta: RequestMeta, signedIn: SignedIn | null): Promise<void> {
    await this.store.revokeSessionByToken(hashToken(token), this.now());
    if (signedIn) await this.audit({ action: "logout", outcome: "ok", userId: signedIn.user.id, ip: meta.ip });
  }

  /** The session behind a cookie token. Seeing it again pushes its idle expiry out, never past its absolute expiry. */
  async resolve(token: string): Promise<SignedIn | null> {
    if (!token) return null;
    const now = this.now();
    const found = await this.store.liveSession(hashToken(token), now);
    if (!found) return null;
    if (now.getTime() - found.session.lastSeenAt.getTime() >= SESSION_TOUCH_MS) {
      await this.store.touchSession(found.session.id, now, new Date(now.getTime() + SESSION_IDLE_MS));
    }
    return found;
  }

  /** True when the session proved its password or code in the last 10 minutes. */
  recentlyAuthenticated(session: Session): boolean {
    return this.now().getTime() - session.reauthAt.getTime() < REAUTH_WINDOW_MS;
  }

  /** Step-up: the password or, for a user with an authenticator, its code. Failures back off like logins. */
  async reauth(signedIn: SignedIn, input: { password?: string; totpCode?: string }, meta: RequestMeta): Promise<CheckResult> {
    const keys = this.throttleKeys(signedIn.user.username, meta);
    const throttled = await this.throttled(keys);
    if (throttled) return throttled;
    const creds = await this.store.credentials(signedIn.user.id);
    const byCode = Boolean(input.totpCode?.trim() && creds?.totpSecretEnc && this.totpMatches(creds.totpSecretEnc, input.totpCode));
    const byPassword = !byCode && Boolean(input.password && creds?.passwordHash && (await verifyPasscodeHash(creds.passwordHash, input.password)));
    if (!byCode && !byPassword) {
      await this.fail(keys, { action: "reauth", userId: signedIn.user.id, ip: meta.ip });
      return { kind: "invalid" };
    }
    await this.store.markReauth(signedIn.session.id, this.now());
    await this.audit({ action: "reauth", outcome: "ok", userId: signedIn.user.id, ip: meta.ip });
    return { kind: "ok" };
  }

  /** `via` names the channel the request came in on, for the audit log. */
  async createInvite(
    actor: User,
    input: { role: unknown; phone: unknown; via: InviteVia },
    meta: RequestMeta,
  ): Promise<{ token: string; invite: Invite }> {
    const via = input.via;
    if (!roleAtLeast(actor.role, "admin")) {
      await this.audit({ action: "invite.create", outcome: "denied", userId: actor.id, ip: meta.ip, detail: { reason: "role", via } });
      throw new AccountInputError("role", "Only the owner and admins can invite people.");
    }
    const role = parseInviteRole(input.role);
    const phone = parsePhone(input.phone);
    if (!canGrant(actor.role, role)) {
      await this.audit({ action: "invite.create", outcome: "denied", userId: actor.id, ip: meta.ip, detail: { role, via } });
      throw new AccountInputError("role", "Only the owner can invite an admin.");
    }
    const token = randomBytes(32).toString("base64url");
    const invite = await this.store.createInvite({
      tokenHash: hashToken(token),
      role,
      phone,
      createdBy: actor.id,
      expiresAt: new Date(this.now().getTime() + INVITE_TTL_MS),
    });
    await this.audit({ action: "invite.create", outcome: "ok", userId: actor.id, target: invite.id, ip: meta.ip, detail: { role, phone, via } });
    return { token, invite };
  }

  openInvite(token: string): Promise<Invite | null> {
    return this.store.openInvite(hashToken(token), this.now());
  }

  /** An admin invite must enrol an authenticator (secret from the invite page plus a code from it). */
  async acceptInvite(
    token: string,
    input: { username: unknown; password: unknown; totpSecret?: string; totpCode?: string },
    meta: RequestMeta,
  ): Promise<AcceptInviteResult> {
    const invite = await this.openInvite(token);
    if (!invite) return { kind: "invite_invalid" };
    const username = parseUsername(input.username);
    const password = parseNewPassword(input.password, username);
    let totpSecretEnc: string | null = null;
    if (totpRequired(invite.role) || input.totpCode?.trim()) {
      if (!input.totpSecret || !input.totpCode || !verifyTotpCode(input.totpSecret, input.totpCode, this.now().getTime())) {
        return { kind: "totp_invalid" };
      }
      totpSecretEnc = encryptSecret(input.totpSecret, this.encryptionKey);
    }
    const outcome = await this.store.acceptInvite({
      tokenHash: hashToken(token),
      username,
      passwordHash: await hashPasscode(password),
      totpSecretEnc,
      now: this.now(),
    });
    if (outcome.kind !== "ok") return outcome;
    const sessionToken = await this.startSession(outcome.user.id, meta, null);
    await this.audit({ action: "invite.accept", outcome: "ok", userId: outcome.user.id, target: invite.id, ip: meta.ip, detail: { role: invite.role } });
    return { kind: "ok", token: sessionToken, user: outcome.user };
  }

  /** Ends every other session of the user, so a stolen session does not outlive a password change. */
  async changePassword(signedIn: SignedIn, input: { current: string; next: unknown }, meta: RequestMeta): Promise<CheckResult> {
    const next = parseNewPassword(input.next, signedIn.user.username);
    const check = await this.reauth(signedIn, { password: input.current }, meta);
    if (check.kind !== "ok") return check;
    await this.store.setPassword(signedIn.user.id, await hashPasscode(next));
    await this.revokeOthers(signedIn);
    await this.audit({ action: "password.change", outcome: "ok", userId: signedIn.user.id, ip: meta.ip });
    return check;
  }

  /** A new authenticator secret, or the one a form sent back, with the URI the app scans. */
  totpEnrollment(label: string, secret: string = generateTotpSecretBase32()): TotpEnrollment {
    return { secret, otpauthUrl: buildOtpAuthUrl(secret, label) };
  }

  async enableTotp(signedIn: SignedIn, input: { secret: string; code: string }, meta: RequestMeta): Promise<boolean> {
    const ok = verifyTotpCode(input.secret, input.code, this.now().getTime());
    await this.audit({ action: "totp.enable", outcome: ok ? "ok" : "fail", userId: signedIn.user.id, ip: meta.ip });
    if (ok) await this.store.setTotp(signedIn.user.id, encryptSecret(input.secret, this.encryptionKey));
    return ok;
  }

  async disableTotp(signedIn: SignedIn, code: string, meta: RequestMeta): Promise<CheckResult | { kind: "required" }> {
    if (totpRequired(signedIn.user.role)) return { kind: "required" };
    const check = await this.reauth(signedIn, { totpCode: code }, meta);
    if (check.kind !== "ok") return check;
    await this.store.setTotp(signedIn.user.id, null);
    await this.audit({ action: "totp.disable", outcome: "ok", userId: signedIn.user.id, ip: meta.ip });
    return check;
  }

  async changePhone(signedIn: SignedIn, raw: unknown, meta: RequestMeta): Promise<boolean> {
    const phone = parsePhone(raw);
    const ok = await this.store.setPhone(signedIn.user.id, phone);
    await this.audit({ action: "phone.change", outcome: ok ? "ok" : "fail", userId: signedIn.user.id, ip: meta.ip, detail: { phone } });
    return ok;
  }

  listSessions(user: User): Promise<Session[]> {
    return this.store.listLiveSessions(user.id, this.now());
  }

  async revokeSession(signedIn: SignedIn, sessionId: string, meta: RequestMeta): Promise<boolean> {
    const ok = isUuid(sessionId) && (await this.store.revokeSession(signedIn.user.id, sessionId, this.now()));
    await this.audit({ action: "session.revoke", outcome: ok ? "ok" : "fail", userId: signedIn.user.id, target: sessionId, ip: meta.ip });
    return ok;
  }

  /**
   * Ends a live session from the Security page: the reader's own, or one of a user they manage.
   * Every try is audited, refusals included, with whose session it was.
   */
  async endSession(signedIn: SignedIn, sessionId: string, meta: RequestMeta): Promise<"ok" | "not_found" | "forbidden"> {
    const now = this.now();
    const holder = isUuid(sessionId) ? await this.store.liveSessionHolder(sessionId, now) : null;
    const entry = { action: "session.revoke", userId: signedIn.user.id, target: sessionId, ip: meta.ip };
    if (!holder) {
      await this.audit({ ...entry, outcome: "fail", detail: { reason: "not_found" } });
      return "not_found";
    }
    if (!mayEndSession(signedIn.user, holder)) {
      await this.audit({ ...entry, outcome: "denied", detail: { of: holder.userId } });
      return "forbidden";
    }
    const ok = await this.store.revokeSession(holder.userId, sessionId, now);
    await this.audit({ ...entry, outcome: ok ? "ok" : "fail", detail: { of: holder.userId } });
    return ok ? "ok" : "not_found";
  }

  listUsers(): Promise<User[]> {
    return this.store.listUsers();
  }

  /** A role change ends every session of the user, so their next session carries the new role from its first request. */
  async setRole(actor: User, targetId: string, rawRole: unknown, meta: RequestMeta): Promise<ManageResult> {
    const role = parseInviteRole(rawRole);
    return this.manage(actor, targetId, "user.role", meta, { role }, async (target) => {
      if (!canGrant(actor.role, role)) return "Only the owner can make someone an admin.";
      if (totpRequired(role) && !target.hasTotp) return "They need an authenticator on their account first.";
      await this.store.setRole(target.id, role);
      return null;
    });
  }

  async disable(actor: User, targetId: string, meta: RequestMeta): Promise<ManageResult> {
    return this.manage(actor, targetId, "user.disable", meta, {}, async (target) => {
      await this.store.setStatus(target.id, "disabled");
      return null;
    });
  }

  private async manage(
    actor: User,
    targetId: string,
    action: string,
    meta: RequestMeta,
    detail: Record<string, unknown>,
    apply: (target: User) => Promise<string | null>,
  ): Promise<ManageResult> {
    const target = isUuid(targetId) ? (await this.store.credentials(targetId as UserId))?.user : undefined;
    if (!target) return { kind: "not_found" };
    const refusal = target.id === actor.id || !canManage(actor.role, target.role) ? "You cannot change this user." : await apply(target);
    if (refusal) {
      await this.audit({ action, outcome: "denied", userId: actor.id, target: target.id, ip: meta.ip, detail });
      return { kind: "forbidden", reason: refusal };
    }
    await this.store.revokeAllSessions(target.id, this.now());
    await this.audit({ action, outcome: "ok", userId: actor.id, target: target.id, ip: meta.ip, detail });
    return { kind: "ok", user: (await this.store.credentials(target.id))!.user };
  }

  private totpMatches(secretEnc: string, code: string): boolean {
    return verifyTotpCode(decryptSecret(secretEnc, this.encryptionKey), code, this.now().getTime());
  }

  /** A new session id on every login; the session the browser already had, if any, ends. */
  private async startSession(userId: UserId, meta: RequestMeta, replacesToken: string | null): Promise<string> {
    const now = this.now();
    if (replacesToken) await this.store.revokeSessionByToken(hashToken(replacesToken), now);
    const token = randomBytes(32).toString("base64url");
    await this.store.createSession({
      userId,
      tokenHash: hashToken(token),
      ip: meta.ip,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
      now,
      idleExpiresAt: new Date(now.getTime() + SESSION_IDLE_MS),
      absoluteExpiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
    });
    return token;
  }

  private async revokeOthers(signedIn: SignedIn): Promise<void> {
    const now = this.now();
    for (const s of await this.store.listLiveSessions(signedIn.user.id, now)) {
      if (s.id !== signedIn.session.id) await this.store.revokeSession(signedIn.user.id, s.id, now);
    }
  }

  private throttleKeys(username: string, meta: RequestMeta): { user: string; ip: string | null } {
    return { user: throttleKey("user", username), ip: meta.ip ? throttleKey("ip", meta.ip) : null };
  }

  private async throttled(keys: { user: string; ip: string | null }): Promise<{ kind: "throttled"; retryAfterSeconds: number } | null> {
    const now = this.now();
    const until = await this.store.throttledUntil([keys.user, ...(keys.ip ? [keys.ip] : [])], now);
    return until ? { kind: "throttled", retryAfterSeconds: Math.ceil((until.getTime() - now.getTime()) / 1000) } : null;
  }

  private async fail(keys: { user: string; ip: string | null }, entry: Omit<AuditEntry, "outcome">): Promise<void> {
    const now = this.now();
    const buckets: Array<[string, number]> = [[keys.user, THROTTLE_FREE.user]];
    if (keys.ip) buckets.push([keys.ip, THROTTLE_FREE.ip]);
    for (const [key, free] of buckets) {
      const failures = await this.store.recordFailure(key, now, THROTTLE_QUIET_MS);
      const delay = backoffSeconds(failures, free);
      if (delay > 0) await this.store.delayBucket(key, new Date(now.getTime() + delay * 1000));
    }
    await this.audit({ ...entry, outcome: "fail" });
  }
}
