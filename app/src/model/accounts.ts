import { COMMON_PASSWORDS } from "./commonPasswords";

export type { TelegramLinkOutcome, UserId } from "./types";
import type { UserId } from "./types";

/** Lowest rank first: a role can do everything the roles before it can. */
export const ROLES = ["member", "admin", "owner"] as const;
export type Role = (typeof ROLES)[number];
export type InviteRole = Exclude<Role, "owner">;
export type UserStatus = "invited" | "active" | "disabled";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id from a URL; anything that is not a UUID cannot name a row. */
export function isUuid(raw: string): boolean {
  return UUID_RE.test(raw);
}

export function roleAtLeast(role: Role, min: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(min);
}

/** Owners and admins must have an authenticator; members may add one. */
export function totpRequired(role: Role): boolean {
  return roleAtLeast(role, "admin");
}

export interface User {
  id: UserId;
  username: string;
  phone: string | null;
  phoneVerifiedAt: Date | null;
  role: Role;
  status: UserStatus;
  hasTotp: boolean;
  /** The Telegram chat this user linked with `/link`, or null. */
  telegramChatId: string | null;
  /** An address a confirm link proved, or null. An unconfirmed address never lands here. */
  email: string | null;
  createdAt: Date;
}

export interface Invite {
  id: string;
  role: InviteRole;
  phone: string;
  expiresAt: Date;
}

/** One audit_log row. The table is append-only. */
export interface AuditEntry {
  action: string;
  outcome: "ok" | "fail" | "denied";
  userId?: UserId | null;
  target?: string | null;
  ip?: string | null;
  detail?: Record<string, unknown>;
}

export interface Session {
  id: string;
  userId: UserId;
  reauthAt: Date;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const SESSION_IDLE_MS = 7 * DAY_MS;
export const SESSION_ABSOLUTE_MS = 30 * DAY_MS;
export const REAUTH_WINDOW_MS = 10 * MINUTE_MS;
export const SESSION_TOUCH_MS = MINUTE_MS;
export const INVITE_TTL_MS = 7 * DAY_MS;

/** A phone check: the code a call reads out works for 10 minutes and 5 tries. */
export const PHONE_CHECK_TTL_MS = 10 * MINUTE_MS;
export const PHONE_CHECK_MAX_ATTEMPTS = 5;
/** Calls that read a code, per hour: this many per user and this many per number. */
export const PHONE_CHECK_CALLS_PER_HOUR = 3;
export const PHONE_CHECK_WINDOW_MS = 60 * MINUTE_MS;
/** A Telegram link code works once, for 10 minutes. */
export const TELEGRAM_CODE_TTL_MS = 10 * MINUTE_MS;

/** Where a user is reached off the panel: the chat they linked and the phone a call verified (null until then). */
export interface UserReach {
  telegramChatId: string | null;
  phone: string | null;
  /** The confirmed email address, or null. */
  email: string | null;
}

/** An email change waits for its confirm link this long; a user starts at most this many an hour. */
export const EMAIL_CONFIRM_TTL_MS = 24 * 60 * MINUTE_MS;
export const EMAIL_CHANGES_PER_HOUR = 3;

/** Where an invite request came from, for the audit log. */
export type InviteVia = "phone" | "telegram" | "panel" | "cli";

/** Failures allowed before backoff starts, per bucket. An IP serves many usernames, so it gets more. */
export const THROTTLE_FREE = { user: 5, ip: 20, telegram: 5 } as const;
export const THROTTLE_MAX_DELAY_SECONDS = 15 * 60;
/** A bucket that has been quiet this long starts over. */
export const THROTTLE_QUIET_MS = 60 * MINUTE_MS;

export type ThrottleBucket = keyof typeof THROTTLE_FREE;

export function throttleKey(bucket: ThrottleBucket, value: string): string {
  return `${bucket}:${value}`;
}

/** Seconds until the next attempt after `failures` failures in a row: 0 for the free ones, then 1, 2, 4… up to the cap. */
export function backoffSeconds(failures: number, free: number): number {
  if (failures <= free) return 0;
  return Math.min(2 ** (failures - free - 1), THROTTLE_MAX_DELAY_SECONDS);
}

export class AccountInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const PHONE_RE = /^\+[1-9][0-9]{6,14}$/;

/** Usernames are stored lowercase, so lookups are case-insensitive by construction. */
export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

export function parseUsername(raw: unknown): string {
  const name = normalizeUsername(String(raw ?? ""));
  if (!USERNAME_RE.test(name)) {
    throw new AccountInputError("username", "Use 3 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.");
  }
  return name;
}

export function parsePhone(raw: unknown): string {
  const phone = String(raw ?? "").replace(/[\s().-]/g, "");
  if (!PHONE_RE.test(phone)) {
    throw new AccountInputError("phone", "Use the international format, such as +14155550123.");
  }
  return phone;
}

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/** One plain address, stored lowercase: no display name, no list. */
export function parseEmail(raw: unknown): string {
  const email = String(raw ?? "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    throw new AccountInputError("email", "Enter one email address, such as you@example.com.");
  }
  return email;
}

export function parseInviteRole(raw: unknown): InviteRole {
  if (raw === "member" || raw === "admin") return raw;
  throw new AccountInputError("role", "The role must be member or admin.");
}

export const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 256;

/** At least 12 characters, not a common password, and not built from the username. No composition rules. */
export function parseNewPassword(raw: unknown, username: string): string {
  const password = String(raw ?? "");
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new AccountInputError("password", `Use at least ${PASSWORD_MIN_LENGTH} characters.`);
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new AccountInputError("password", `Use at most ${PASSWORD_MAX_LENGTH} characters.`);
  }
  const lower = password.toLowerCase();
  const withoutUsername = lower.replaceAll(username, "");
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(password) || withoutUsername.length < PASSWORD_MIN_LENGTH) {
    throw new AccountInputError("password", "That password is too easy to guess. Try a few unrelated words.");
  }
  return password;
}
