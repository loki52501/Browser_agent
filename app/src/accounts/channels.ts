/**
 * Who is on the phone, on Telegram and at an email address. A number names a user once a call to
 * it read a code the user typed back on /account; a chat names a user once it sent `/link <code>`
 * from that page; an address is a user's once they opened the link sent to it. Strangers (an
 * unverified or unknown number, an unlinked chat) reach no harness, and each is written to the
 * audit log once.
 */
import { randomBytes } from "node:crypto";
import type { MailAdapter } from "../adapters/mail/Mail";
import { generateRandomNumericCode, hashPasscode, hashToken, verifyPasscodeHash } from "../auth/crypto";
import {
  backoffSeconds,
  EMAIL_CHANGES_PER_HOUR,
  EMAIL_CONFIRM_TTL_MS,
  parseEmail,
  PHONE_CHECK_CALLS_PER_HOUR,
  PHONE_CHECK_MAX_ATTEMPTS,
  PHONE_CHECK_TTL_MS,
  PHONE_CHECK_WINDOW_MS,
  parsePhone,
  TELEGRAM_CODE_TTL_MS,
  THROTTLE_FREE,
  THROTTLE_QUIET_MS,
  throttleKey,
  type AuditEntry,
  type TelegramLinkOutcome,
  type User,
  type UserId,
  type UserReach,
} from "../model/accounts";
import type { AccountsStore } from "../model/store/pgAccounts";
import { UNKNOWN_CALLER_ACTION, UNKNOWN_CHAT_ACTION } from "./securityApi";
import type { RequestMeta } from "./service";

/** Places the call that reads a code aloud to a number. */
export type CodeCaller = (phone: string, code: string) => Promise<{ placed: boolean; vapiCallId?: string; error?: string }>;

export type StartPhoneCheckResult =
  | { kind: "calling"; expiresAt: Date }
  | { kind: "no_phone" }
  | { kind: "throttled"; retryAfterSeconds: number }
  | { kind: "call_failed" };

export type ConfirmPhoneResult = "verified" | "wrong_code" | "no_check" | "too_many_tries";

/** Letters and digits no one misreads (no 0/O, 1/I/L): 31 of them, so 10 make about 49 bits. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const TELEGRAM_CODE_LENGTH = 10;
/** Strangers remembered per process, so each gets one reply and one audit row; then it starts over. */
const STRANGERS_REMEMBERED = 10_000;

function linkCode(): string {
  const bytes = randomBytes(TELEGRAM_CODE_LENGTH);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

/** What a person types after /link: case, spaces and dashes do not matter. */
export function normalizeLinkCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]/g, "");
}

class Seen {
  private readonly ids = new Set<string>();

  /** True the first time an id is seen. */
  first(id: string): boolean {
    if (this.ids.has(id)) return false;
    if (this.ids.size >= STRANGERS_REMEMBERED) this.ids.clear();
    this.ids.add(id);
    return true;
  }
}

export interface ChannelAccountsOptions {
  store: AccountsStore;
  audit: (entry: AuditEntry) => Promise<void>;
  /** Null when Vapi outbound calling is not configured: no check can start. */
  callCode: CodeCaller | null;
  /** Sends the link that confirms an email address; an unconfigured adapter means no address can be added. */
  mail?: MailAdapter;
  /** The public base URL the confirm link starts with. */
  publicBaseUrl?: () => string;
  now?: () => Date;
}

export type StartEmailChangeResult =
  | { kind: "sent"; email: string; expiresAt: Date }
  | { kind: "no_mail" }
  | { kind: "taken" }
  | { kind: "throttled"; retryAfterSeconds: number }
  | { kind: "send_failed" };

export type ConfirmEmailResult = { kind: "confirmed"; email: string } | { kind: "invalid" } | { kind: "taken" };

export class ChannelAccounts {
  private readonly store: AccountsStore;
  private readonly audit: (entry: AuditEntry) => Promise<void>;
  private readonly callCode: CodeCaller | null;
  private readonly mail: MailAdapter | null;
  private readonly publicBaseUrl: () => string;
  private readonly now: () => Date;
  private readonly strangerChats = new Seen();
  private readonly strangerCalls = new Seen();

  constructor(options: ChannelAccountsOptions) {
    this.store = options.store;
    this.audit = options.audit;
    this.callCode = options.callCode;
    this.mail = options.mail ?? null;
    this.publicBaseUrl = options.publicBaseUrl ?? (() => "");
    this.now = options.now ?? (() => new Date());
  }

  get canCallCodes(): boolean {
    return this.callCode !== null;
  }

  get canSendEmail(): boolean {
    return this.mail?.isConfigured() === true;
  }

  /**
   * Sends a confirm link to the address; it becomes the user's when the link is opened. A new
   * request cancels the one waiting. At most 3 an hour per user, counted before the email goes out.
   */
  async startEmailChange(user: User, raw: unknown, meta: RequestMeta): Promise<StartEmailChangeResult> {
    const email = parseEmail(raw);
    const entry = { action: "email.change", userId: user.id, target: email, ip: meta.ip };
    if (!this.mail?.isConfigured()) return { kind: "no_mail" };
    const now = this.now();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + EMAIL_CONFIRM_TTL_MS);
    const opened = await this.store.openEmailChange({
      userId: user.id,
      email,
      tokenHash: hashToken(token),
      now,
      expiresAt,
      windowStart: new Date(now.getTime() - 60 * 60_000),
      limit: EMAIL_CHANGES_PER_HOUR,
    });
    if (opened.kind !== "ok") {
      await this.audit({ ...entry, outcome: "denied", detail: { reason: opened.kind } });
      if (opened.kind === "taken") return opened;
      return { kind: "throttled", retryAfterSeconds: Math.max(1, Math.ceil((opened.retryAt.getTime() - now.getTime()) / 1000)) };
    }
    const link = `${this.publicBaseUrl().replace(/\/+$/, "")}/account/email/confirm/${token}`;
    try {
      await this.mail.send({
        to: email,
        subject: "Confirm your email address",
        text: [
          `Hi ${user.username},`,
          "",
          "Open this link to use this address for your agent's approval and verification links:",
          link,
          "",
          `It works once, until ${expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
          "If you did not ask for this, ignore this email.",
        ].join("\n"),
      });
    } catch (err) {
      await this.audit({ ...entry, outcome: "fail", detail: { reason: "send_failed", error: err instanceof Error ? err.message : String(err) } });
      return { kind: "send_failed" };
    }
    await this.audit({ ...entry, outcome: "ok" });
    return { kind: "sent", email, expiresAt };
  }

  /** The address waiting for its confirm link, if any. */
  waitingEmail(user: User): Promise<{ email: string; expiresAt: Date } | null> {
    return this.store.waitingEmailChange(user.id, this.now());
  }

  /** The confirm link was opened: the token alone names the user and the address. */
  async confirmEmail(token: string, meta: RequestMeta): Promise<ConfirmEmailResult> {
    const result = await this.store.useEmailChange(hashToken(token), this.now());
    if (result.kind === "invalid") {
      await this.audit({ action: "email.verify", outcome: "fail", ip: meta.ip, detail: { reason: "invalid" } });
      return result;
    }
    if (result.kind === "taken") {
      await this.audit({ action: "email.verify", outcome: "denied", userId: result.userId, ip: meta.ip, detail: { reason: "taken" } });
      return { kind: "taken" };
    }
    await this.audit({ action: "email.verify", outcome: "ok", userId: result.userId, target: result.email, ip: meta.ip });
    return { kind: "confirmed", email: result.email };
  }

  async removeEmail(user: User, meta: RequestMeta): Promise<boolean> {
    const removed = await this.store.removeEmail(user.id, this.now());
    await this.audit({ action: "email.remove", outcome: removed ? "ok" : "fail", userId: user.id, target: removed, ip: meta.ip });
    return removed !== null;
  }

  /**
   * Calls the user's number and reads a fresh 6-digit code. At most 3 calls an hour for the
   * user, and 3 for the number whoever asks, counted before the call so a failed call counts too.
   */
  async startPhoneCheck(user: User, meta: RequestMeta): Promise<StartPhoneCheckResult> {
    if (!user.phone || !this.callCode) return { kind: "no_phone" };
    const now = this.now();
    const code = generateRandomNumericCode(6);
    const expiresAt = new Date(now.getTime() + PHONE_CHECK_TTL_MS);
    const opened = await this.store.openPhoneCheck({
      userId: user.id,
      phone: user.phone,
      codeHash: await hashPasscode(code),
      now,
      expiresAt,
      windowStart: new Date(now.getTime() - PHONE_CHECK_WINDOW_MS),
      limit: PHONE_CHECK_CALLS_PER_HOUR,
    });
    const entry = { action: "phone.verify.call", userId: user.id, target: user.phone, ip: meta.ip };
    if (opened.kind === "throttled") {
      await this.audit({ ...entry, outcome: "denied", detail: { reason: "throttled" } });
      return { kind: "throttled", retryAfterSeconds: Math.max(1, Math.ceil((opened.retryAt.getTime() - now.getTime()) / 1000)) };
    }
    const call = await this.callCode(user.phone, code);
    if (call.vapiCallId) await this.store.setPhoneCheckCall(opened.id, call.vapiCallId);
    await this.audit({ ...entry, outcome: call.placed ? "ok" : "fail", detail: call.placed ? { call: call.vapiCallId ?? null } : { error: call.error ?? "not placed" } });
    return call.placed ? { kind: "calling", expiresAt } : { kind: "call_failed" };
  }

  /** The code the call read. Five tries per code; a right code verifies the number the user has now. */
  async confirmPhone(user: User, rawCode: string, meta: RequestMeta): Promise<ConfirmPhoneResult> {
    const now = this.now();
    const check = await this.store.openPhoneCheckFor(user.id, now);
    const entry = { action: "phone.verify", userId: user.id, target: user.phone, ip: meta.ip };
    if (!check) {
      await this.audit({ ...entry, outcome: "fail", detail: { reason: "no_check" } });
      return "no_check";
    }
    if (!(await this.store.spendPhoneCheckAttempt(check.id, PHONE_CHECK_MAX_ATTEMPTS))) {
      await this.audit({ ...entry, outcome: "denied", detail: { reason: "too_many_tries" } });
      return "too_many_tries";
    }
    const code = rawCode.replace(/\D/g, "");
    if (code.length !== 6 || !(await verifyPasscodeHash(check.codeHash, code))) {
      await this.audit({ ...entry, outcome: "fail", detail: { reason: "wrong_code", attempt: check.attempts + 1 } });
      return check.attempts + 1 >= PHONE_CHECK_MAX_ATTEMPTS ? "too_many_tries" : "wrong_code";
    }
    const ok = await this.store.confirmPhoneCheck(check.id, user.id, check.phone, now);
    await this.audit({ ...entry, outcome: ok ? "ok" : "fail", detail: ok ? {} : { reason: "phone_changed" } });
    return ok ? "verified" : "no_check";
  }

  /** A one-time code for `/link`, shown once on the account page. */
  async telegramCode(user: User, meta: RequestMeta): Promise<{ code: string; expiresAt: Date }> {
    const now = this.now();
    const code = linkCode();
    const expiresAt = new Date(now.getTime() + TELEGRAM_CODE_TTL_MS);
    await this.store.createTelegramCode(user.id, hashToken(code), expiresAt, now);
    await this.audit({ action: "telegram.code", outcome: "ok", userId: user.id, ip: meta.ip });
    return { code, expiresAt };
  }

  async unlinkTelegram(user: User, meta: RequestMeta): Promise<boolean> {
    const chat = await this.store.unlinkTelegram(user.id);
    await this.audit({ action: "telegram.unlink", outcome: chat ? "ok" : "fail", userId: user.id, target: chat, ip: meta.ip });
    return chat !== null;
  }

  /** `/link <code>` sent from a chat. Wrong codes back off per chat, like sign-ins. */
  async linkTelegram(chatId: string, rawCode: string): Promise<TelegramLinkOutcome> {
    const now = this.now();
    const bucket = throttleKey("telegram", chatId);
    if (await this.store.throttledUntil([bucket], now)) {
      await this.audit({ action: "telegram.link", outcome: "denied", target: chatId, detail: { reason: "throttled" } });
      return "throttled";
    }
    const result = await this.store.useTelegramCode(hashToken(normalizeLinkCode(rawCode)), chatId, now);
    if (result.kind === "invalid") {
      const failures = await this.store.recordFailure(bucket, now, THROTTLE_QUIET_MS);
      const delay = backoffSeconds(failures, THROTTLE_FREE.telegram);
      if (delay > 0) await this.store.delayBucket(bucket, new Date(now.getTime() + delay * 1000));
      await this.audit({ action: "telegram.link", outcome: "fail", target: chatId, detail: { reason: "invalid_code" } });
      return "invalid";
    }
    if (result.kind === "chat_taken") {
      await this.audit({ action: "telegram.link", outcome: "denied", userId: result.userId, target: chatId, detail: { reason: "chat_taken" } });
      return "chat_taken";
    }
    await this.store.clearBucket(bucket);
    await this.audit({
      action: "telegram.link",
      outcome: "ok",
      userId: result.userId,
      target: chatId,
      detail: result.kind === "linked" ? { previousChat: result.previousChatId } : { already: true },
    });
    return result.kind;
  }

  async userOfChat(chatId: string): Promise<UserId | null> {
    return (await this.store.userByTelegramChat(chatId))?.id ?? null;
  }

  /** The user whose verified number is calling. Caller ID can be spoofed: see the approval rules. */
  async userOfCaller(number: string): Promise<UserId | null> {
    let phone: string;
    try {
      phone = parsePhone(number);
    } catch {
      return null;
    }
    return (await this.store.userByVerifiedPhone(phone))?.id ?? null;
  }

  isCodeCall(vapiCallId: string): Promise<boolean> {
    return this.store.isPhoneCheckCall(vapiCallId);
  }

  reachOf(userId: UserId): Promise<UserReach> {
    return this.store.reachOf(userId);
  }

  /** A message from an unlinked chat: audited once per chat. True the first time, when it gets its one reply. */
  async strangerChat(chatId: string): Promise<boolean> {
    if (!this.strangerChats.first(chatId)) return false;
    await this.audit({ action: UNKNOWN_CHAT_ACTION, outcome: "denied", target: chatId });
    return true;
  }

  /** A call from a number no account has verified: audited once per call. */
  async strangerCall(callId: string, number: string | null): Promise<void> {
    if (!this.strangerCalls.first(callId || `number:${number}`)) return;
    await this.audit({ action: UNKNOWN_CALLER_ACTION, outcome: "denied", target: number, detail: { call: callId || null } });
  }

  /**
   * Startup: the owner's chat and number from the environment (TELEGRAM_CHAT_ID,
   * OWNER_PHONE_NUMBER) were the owner's before accounts existed, so they stay the owner's.
   * Idempotent; returns what it did.
   */
  async adoptOwnerChannels(input: { telegramChatId?: string; phone?: string }): Promise<string[]> {
    const done: string[] = [];
    const chat = input.telegramChatId?.trim();
    if (chat && /^-?\d{1,19}$/.test(chat) && (await this.store.linkOwnerChat(chat))) {
      const owner = (await this.store.owner())?.user;
      await this.audit({ action: "telegram.link", outcome: "ok", userId: owner?.id, target: chat, detail: { via: "TELEGRAM_CHAT_ID" } });
      done.push(`linked Telegram chat ${chat} to the owner`);
    }
    let phone: string | null = null;
    try {
      phone = input.phone ? parsePhone(input.phone) : null;
    } catch {
      phone = null;
    }
    if (phone && (await this.store.verifyOwnerPhone(phone, this.now()))) {
      const owner = (await this.store.owner())?.user;
      await this.audit({ action: "phone.verify", outcome: "ok", userId: owner?.id, target: phone, detail: { via: "OWNER_PHONE_NUMBER" } });
      done.push(`verified the owner's phone ${phone}`);
    }
    return done;
  }
}
