import QRCode from "qrcode";
import { PASSWORD_MIN_LENGTH, roleAtLeast, type Invite, type Session, type User } from "../model/accounts";

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:2rem}
label{display:block;margin:.8rem 0 .2rem}input,select{font:inherit;padding:.4rem;width:100%;box-sizing:border-box}
button{font:inherit;padding:.4rem 1rem;margin-top:1rem;cursor:pointer}
.error{color:#b00020}.ok{color:#11692b}.muted{color:#666;font-size:.9em}
table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:.3rem .4rem;border-bottom:1px solid #ddd}
form.inline{display:inline}form.inline button{margin:0;padding:.1rem .6rem}code{word-break:break-all}`;

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="same-origin"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

function notice(error?: string, message?: string): string {
  return `${error ? `<p class="error">${esc(error)}</p>` : ""}${message ? `<p class="ok">${esc(message)}</p>` : ""}`;
}

export function loginPage(input: { next: string; error?: string; username?: string }): string {
  return layout(
    "Sign in",
    `<h1>Sign in</h1>${notice(input.error)}
<form method="post" action="/login">
<input type="hidden" name="next" value="${esc(input.next)}">
<label for="username">Username</label><input id="username" name="username" autocomplete="username" value="${esc(input.username)}" required autofocus>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<label for="totp">Authenticator code <span class="muted">(if you set one up)</span></label>
<input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*">
<button type="submit">Sign in</button></form>
<p class="muted">No account? Ask your admin for an invite.</p>`,
  );
}

export function reauthPage(input: { next: string; user: User; error?: string }): string {
  return layout(
    "Confirm it's you",
    `<h1>Confirm it's you</h1><p>This change needs your password${input.user.hasTotp ? " or authenticator code" : ""} from the last 10 minutes.</p>${notice(input.error)}
<form method="post" action="/account/reauth">
<input type="hidden" name="next" value="${esc(input.next)}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" autofocus>
${input.user.hasTotp ? `<label for="totp">or authenticator code</label><input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code">` : ""}
<button type="submit">Confirm</button></form>`,
  );
}

async function totpFields(secret: string, otpauthUrl: string): Promise<string> {
  const qr = await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 200 });
  return `<p>Scan this with an authenticator app, or enter the key by hand.</p>
<img src="${esc(qr)}" alt="QR code for your authenticator app" width="200" height="200">
<p class="muted">Key: <code>${esc(secret)}</code></p>
<input type="hidden" name="totp_secret" value="${esc(secret)}">
<label for="totp">Code from the app</label><input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" required>`;
}

export async function invitePage(input: {
  token: string;
  invite: Invite;
  totp: { secret: string; otpauthUrl: string } | null;
  error?: string;
  username?: string;
}): Promise<string> {
  return layout(
    "Create your account",
    `<h1>Create your account</h1><p>You were invited as ${input.invite.role === "admin" ? "an admin" : "a member"} for ${esc(input.invite.phone)}.</p>${notice(input.error)}
<form method="post" action="/invite/${esc(input.token)}">
<label for="username">Username</label><input id="username" name="username" autocomplete="username" value="${esc(input.username)}" required>
<label for="password">Password <span class="muted">(at least ${PASSWORD_MIN_LENGTH} characters)</span></label>
<input id="password" name="password" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_LENGTH}" required>
${input.totp ? await totpFields(input.totp.secret, input.totp.otpauthUrl) : ""}
<button type="submit">Create account</button></form>`,
  );
}

export function inviteGonePage(): string {
  return layout("Invite not valid", `<h1>This invite is not valid</h1><p>It was used already or it expired. Ask your admin for a new one.</p>`);
}

export async function totpSetupPage(input: { secret: string; otpauthUrl: string; error?: string }): Promise<string> {
  return layout(
    "Set up an authenticator",
    `<h1>Set up an authenticator</h1>${notice(input.error)}
<form method="post" action="/account/totp/confirm">${await totpFields(input.secret, input.otpauthUrl)}
<button type="submit">Turn on</button></form><p><a href="/account">Back to your account</a></p>`,
  );
}

export function forbiddenPage(user: User): string {
  return layout(
    "Not available",
    `<h1>Not available to your account</h1><p>You are signed in as ${esc(user.username)} (${esc(user.role)}). This page needs a different role.</p>
<p><a href="/account">Your account</a></p>`,
  );
}

function sessionRows(sessions: Session[], currentId: string): string {
  return sessions
    .map(
      (s) => `<tr><td>${esc(s.userAgent ?? "unknown device")}${s.id === currentId ? " <strong>(this one)</strong>" : ""}<br><span class="muted">${esc(s.ip ?? "")}</span></td>
<td>${esc(s.lastSeenAt.toISOString().slice(0, 16).replace("T", " "))} UTC</td>
<td><form class="inline" method="post" action="/account/sessions/${esc(s.id)}/revoke"><button>${s.id === currentId ? "Sign out" : "Revoke"}</button></form></td></tr>`,
    )
    .join("");
}

function phoneCheck(user: User, canCallCodes: boolean): string {
  if (!user.phone || user.phoneVerifiedAt) return "";
  if (!canCallCodes) return `<p class="muted">Checking a number by call is not set up on this server.</p>`;
  return `<p>Calls from this number reach your agent once it is verified. We call it and read a 6-digit code.</p>
<form method="post" action="/account/phone/verify"><button>Call me with a code</button></form>
<form method="post" action="/account/phone/confirm">
<label for="phone-code">Code from the call</label><input id="phone-code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" required>
<button type="submit">Verify</button></form>`;
}

function telegramSection(user: User, code?: { code: string; expiresAt: Date }): string {
  const shown = code
    ? `<p class="ok">Send this to the agent's Telegram bot from the chat you want to link. It works once, for 10 minutes:<br><code>/link ${esc(code.code)}</code></p>`
    : "";
  if (user.telegramChatId) {
    return `<h2>Telegram</h2><p>Linked to chat ${esc(user.telegramChatId)}. Tasks, approvals and portal links for you go there.</p>${shown}
<form class="inline" method="post" action="/account/telegram/code"><button>Link a different chat</button></form>
<form class="inline" method="post" action="/account/telegram/unlink"><button>Unlink</button></form>`;
  }
  return `<h2>Telegram</h2><p>Not linked.</p>${shown}<form method="post" action="/account/telegram/code"><button>Get a link code</button></form>`;
}

function emailSection(user: User, canSendEmail: boolean, waiting: { email: string; expiresAt: Date } | null): string {
  const current = user.email
    ? `<p>${esc(user.email)} (confirmed). Approval and verification links go here when Telegram does not reach you.</p>
<form class="inline" method="post" action="/account/email/remove"><button>Remove</button></form>`
    : `<p>None. Add one to get approval and verification links when Telegram does not reach you.</p>`;
  const pending = waiting
    ? `<p class="muted">Waiting for you to open the link sent to ${esc(waiting.email)} (until ${esc(waiting.expiresAt.toISOString().slice(0, 16).replace("T", " "))} UTC).</p>`
    : "";
  const form = canSendEmail
    ? `<form method="post" action="/account/email">
<label for="email">${user.email ? "New address" : "Address"}</label><input id="email" name="email" type="email" autocomplete="email" required>
<button type="submit">Send a confirm link</button></form>`
    : `<p class="muted">Email is not set up on this server.</p>`;
  return `<h2>Email</h2>${current}${pending}${form}`;
}

export function confirmEmailPage(input: { token: string }): string {
  return layout(
    "Confirm your email",
    `<h1>Confirm your email address</h1><p>Use this address for your agent's approval and verification links?</p>
<form method="post" action="/account/email/confirm/${esc(input.token)}"><button type="submit">Confirm</button></form>`,
  );
}

export function emailConfirmedPage(email: string): string {
  return layout("Email confirmed", `<h1>Email confirmed</h1><p>${esc(email)} is now your address.</p><p><a href="/account">Your account</a></p>`);
}

export function emailNotConfirmedPage(reason: "invalid" | "taken"): string {
  return layout(
    "Email not confirmed",
    `<h1>This link did not work</h1><p>${
      reason === "taken" ? "That address belongs to another account." : "It was used already, replaced by a newer request, or it expired. Ask for a new one on your account page."
    }</p><p><a href="/account">Your account</a></p>`,
  );
}

export function accountPage(input: {
  user: User;
  currentSessionId: string;
  sessions: Session[];
  users: User[] | null;
  /** Null when the server has no channel linking (then neither section shows). */
  channels?: { canCallCodes: boolean; canSendEmail?: boolean; waitingEmail?: { email: string; expiresAt: Date } | null } | null;
  /** The panel links back to the console; the public app has no console. */
  consoleLink?: boolean;
  telegramCode?: { code: string; expiresAt: Date };
  inviteUrl?: string;
  error?: string;
  message?: string;
}): string {
  const { user } = input;
  const admin = roleAtLeast(user.role, "admin");
  return layout(
    "Your account",
    `<h1>${esc(user.username)}</h1><p>Role: ${esc(user.role)}. Phone: ${esc(user.phone ?? "none")}${user.phone ? (user.phoneVerifiedAt ? " (verified)" : " (not verified yet)") : ""}.</p>
${notice(input.error, input.message)}
<form class="inline" method="post" action="/logout"><button>Sign out</button></form>

<h2>Sessions</h2><table><tr><th>Device</th><th>Last seen</th><th></th></tr>${sessionRows(input.sessions, input.currentSessionId)}</table>

<h2>Password</h2><form method="post" action="/account/password">
<label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required>
<label for="next">New password <span class="muted">(at least ${PASSWORD_MIN_LENGTH} characters)</span></label>
<input id="next" name="next" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_LENGTH}" required>
<button type="submit">Change password</button></form>

<h2>Authenticator</h2>${
      user.hasTotp
        ? admin
          ? `<p>On. Your role requires it.</p>`
          : `<p>On.</p><form method="post" action="/account/totp/disable"><label for="code">Code from the app</label><input id="code" name="totp" inputmode="numeric" required><button>Turn off</button></form>`
        : `<p>Off.</p><form method="post" action="/account/totp"><button>Set up</button></form>`
    }

<h2>Phone</h2><form method="post" action="/account/phone">
<label for="phone">Number</label><input id="phone" name="phone" value="${esc(user.phone ?? "")}" placeholder="+14155550123" required>
<button type="submit">Save</button></form>
${
  input.channels
    ? `${phoneCheck(user, input.channels.canCallCodes)}${telegramSection(user, input.telegramCode)}${emailSection(user, input.channels.canSendEmail ?? false, input.channels.waitingEmail ?? null)}`
    : ""
}
${
  input.users
    ? `<h2>Invite someone</h2>${input.inviteUrl ? `<p class="ok">Send this link to them. It works once, for 7 days:<br><code>${esc(input.inviteUrl)}</code></p>` : ""}
<form method="post" action="/account/invite">
<label for="invite-phone">Their phone</label><input id="invite-phone" name="phone" placeholder="+14155550123" required>
<label for="invite-role">Role</label><select id="invite-role" name="role"><option value="member">member</option>${user.role === "owner" ? `<option value="admin">admin</option>` : ""}</select>
<label for="invite-deliver">The link</label><select id="invite-deliver" name="deliver"><option value="">show it here</option><option value="telegram">send it to my Telegram</option><option value="email">send it to my email</option></select>
<button type="submit">Create invite</button></form>
<h2>Users</h2><table><tr><th>Username</th><th>Role</th><th>Status</th><th>Phone</th></tr>${input.users
        .map((u) => `<tr><td>${esc(u.username)}</td><td>${esc(u.role)}</td><td>${esc(u.status)}</td><td>${esc(u.phone ?? "")}</td></tr>`)
        .join("")}</table>`
    : ""
}
${input.consoleLink === false ? "" : `<p><a href="/">Back to the console</a></p>`}`,
  );
}
