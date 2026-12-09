/**
 * Invite links asked for on a channel: a phone call, a Telegram chat or the panel. The link goes
 * only to the requester's own linked Telegram chat or confirmed email address, never back over
 * the channel that asked (a call never hears it), so a spoofed caller ID cannot obtain one.
 * Nothing here is reachable from the browser agent: no planner tool creates invites.
 */
import type { MailAdapter } from "../adapters/mail/Mail";
import { AccountInputError, roleAtLeast, type Invite, type InviteVia, type User, type UserId } from "../model/accounts";
import type { InviteAsk, InviteDelivery, InviteSent } from "../model/types";
import type { Accounts, RequestMeta } from "./service";

export type { InviteAsk, InviteDelivery, InviteSent };

export interface InviteLinksOptions {
  accounts: Pick<Accounts, "createInvite" | "audit">;
  /** The requester as the database has them now (role, status, linked chat, confirmed email). */
  userOf: (id: UserId) => Promise<User | null>;
  /** The public base URL the link starts with: the sign-up pages are served there. */
  publicBaseUrl: () => string;
  /** Sends a Telegram message; absent when no bot is set up. */
  telegram?: (chatId: string, text: string) => Promise<void>;
  mail?: MailAdapter;
  /** OWNER_EMAIL: the owner's address when they have not confirmed one on /account. */
  ownerEmail?: string;
}

type Destination = { to: "telegram"; chatId: string } | { to: "email"; address: string } | { refused: string };

function utc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The message that carries the link, on Telegram or by email. */
export function inviteMessage(url: string, invite: Pick<Invite, "role" | "phone" | "expiresAt">): string {
  return [
    `Invite link for ${invite.phone} (${invite.role}). It works once, until ${utc(invite.expiresAt)}:`,
    url,
    "Send it only to that person: whoever opens it first creates the account.",
  ].join("\n");
}

export class InviteLinks {
  constructor(private readonly options: InviteLinksOptions) {}

  url(token: string): string {
    return `${this.options.publicBaseUrl().replace(/\/+$/, "")}/invite/${token}`;
  }

  /** An invite whose link the caller shows to the requester themselves (the signed-in panel). */
  async create(actor: User, input: { role: unknown; phone: unknown }, via: InviteVia, meta: RequestMeta): Promise<{ url: string; invite: Invite }> {
    const { token, invite } = await this.options.accounts.createInvite(actor, { ...input, via }, meta);
    return { url: this.url(token), invite };
  }

  /**
   * Makes an invite and sends its link to the requester's own Telegram chat or email. Members
   * are refused, and so is a requester with nowhere to send it (checked before an invite exists).
   */
  async send(requesterId: UserId, ask: InviteAsk, via: InviteVia, meta: RequestMeta): Promise<InviteSent> {
    const user = await this.options.userOf(requesterId);
    if (!user || user.status !== "active") return { kind: "refused", reason: "This account cannot invite anyone." };
    // A member has no destination to check: createInvite refuses them and audits it.
    const destination = roleAtLeast(user.role, "admin") ? this.destination(user, ask.deliver) : null;
    if (destination && "refused" in destination) {
      await this.options.accounts.audit({ action: "invite.create", outcome: "denied", userId: user.id, ip: meta.ip, detail: { reason: "no_channel", via, deliver: ask.deliver ?? null } });
      return { kind: "refused", reason: destination.refused };
    }
    let created: { token: string; invite: Invite };
    try {
      created = await this.options.accounts.createInvite(user, { role: ask.role ?? "member", phone: ask.phone, via }, meta);
    } catch (err) {
      if (err instanceof AccountInputError) return { kind: "refused", reason: err.message };
      throw err;
    }
    if (!destination) throw new Error("createInvite accepted a member");
    const text = inviteMessage(this.url(created.token), created.invite);
    const sendEntry = { action: "invite.send", userId: user.id, target: created.invite.id, ip: meta.ip };
    try {
      if (destination.to === "telegram") await this.options.telegram!(destination.chatId, text);
      else await this.options.mail!.send({ to: destination.address, subject: "Invite link", text });
    } catch (err) {
      await this.options.accounts.audit({ ...sendEntry, outcome: "fail", detail: { to: destination.to, via, error: err instanceof Error ? err.message : String(err) } });
      return { kind: "refused", reason: `The invite was made, but sending it to your ${destination.to === "telegram" ? "Telegram" : "email"} failed. Ask again in a minute.` };
    }
    await this.options.accounts.audit({ ...sendEntry, outcome: "ok", detail: { to: destination.to, via } });
    return { kind: "sent", to: destination.to, phone: created.invite.phone, role: created.invite.role, expiresAt: created.invite.expiresAt };
  }

  /** Telegram by default; email when asked for or when no chat is linked. Only the requester's own. */
  private destination(user: User, deliver: InviteDelivery | undefined): Destination {
    const chatId = this.options.telegram ? user.telegramChatId : null;
    if (deliver !== "email" && chatId) return { to: "telegram", chatId };
    if (deliver === "telegram") return { refused: "Telegram does not reach you. Link a chat on your account page, or ask for the link by email." };
    const address = user.email ?? (user.role === "owner" ? this.options.ownerEmail?.trim() || null : null);
    const mailReady = this.options.mail?.isConfigured() === true;
    if (address && mailReady) return { to: "email", address };
    if (address) return { refused: "Email is not set up on this server, so the link cannot be emailed." };
    if (deliver === "email") return { refused: "You have no confirmed email address. Add one on your account page, or get the link on Telegram." };
    return { refused: "There is nowhere to send the link. Link a Telegram chat or confirm an email address on your account page first." };
  }
}
