import express, { type Request, type Response } from "express";
import { AccountInputError, roleAtLeast, SESSION_ABSOLUTE_MS, type Role, type User } from "../model/accounts";
import type { ChannelAccounts } from "./channels";
import type { InviteDelivery, InviteLinks } from "./invites";
import * as pages from "./pages";
import type { Accounts, RequestMeta, SignedIn } from "./service";

/** HttpOnly, Secure, SameSite=Strict, Path=/ and no Domain: the browser keeps it to this exact origin. */
export const SESSION_COOKIE = "__Host-sid";

/**
 * Who may open which part of the panel. Every signed-in user has a harness of their own: the
 * panel, its API and event stream, and the monitor answer with that user's tasks only (admins see
 * everyone's runs in the monitor). Model settings and the process-wide monitor pages are admin-only.
 */
export function panelAccess(path: string): { role: Role; stepUpWrites: boolean } {
  if (/^\/settings(\/|$)/.test(path)) return { role: "admin", stepUpWrites: true };
  if (/^\/monitor\/api\/(system|store)(\/|$)/.test(path)) return { role: "admin", stepUpWrites: false };
  return { role: "member", stepUpWrites: false };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isWrite(req: Request): boolean {
  return !SAFE_METHODS.has(req.method);
}

/**
 * A state-changing request must carry an Origin whose host is the host it was sent to. Under a
 * no-referrer policy a browser sends `Origin: null` on its own form posts; then the browser's
 * Sec-Fetch-Site, which page scripts cannot set, has to say same-origin.
 */
function sameOrigin(req: Request, trusted: readonly string[]): boolean {
  const origin = req.get("origin");
  if (!origin || origin === "null") return req.get("sec-fetch-site") === "same-origin";
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  return parsed.host === req.get("host") || parsed.host === req.host || trusted.includes(parsed.origin);
}

/** The origin of a URL (scheme, host and port), or null when it is not one. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

function meta(req: Request): RequestMeta {
  return { ip: req.ip ?? null, userAgent: req.get("user-agent") ?? null };
}

/**
 * Only a path on this site: no scheme, no `//host`, no backslashes or control characters. The
 * public app serves the account pages alone, so there only an /account path is a place to land.
 */
function safeNext(raw: unknown, surface: AccountsSurface): string {
  const next = typeof raw === "string" ? raw : "";
  const onSite = /^\/(?![/\\])[^\\\x00-\x1f]*$/.test(next);
  if (surface === "panel") return onSite ? next : "/";
  return onSite && /^\/account(\/|\?|$)/.test(next) ? next : "/account";
}

function wantsHtml(req: Request): boolean {
  return req.method === "GET" && req.accepts(["json", "html"]) === "html";
}

function field(req: Request, name: string): string {
  const value = (req.body as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : "";
}

function userJson(u: User) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    status: u.status,
    phone: u.phone,
    phoneVerified: u.phoneVerifiedAt !== null,
    telegramLinked: u.telegramChatId !== null,
    hasTotp: u.hasTotp,
    createdAt: u.createdAt.toISOString(),
  };
}

function signedInOf(res: Response): SignedIn {
  return res.locals.signedIn as SignedIn;
}

/** The user the guard signed in for this request. Only for routes mounted after the guard. */
export function signedInUser(res: Response): User {
  return signedInOf(res).user;
}

const bodies: express.RequestHandler[] = [express.urlencoded({ extended: false, limit: "16kb" }), express.json({ limit: "16kb" })];

export interface AccountsHttp {
  /** CSRF: refuses a state-changing request from another origin. Mount before every route it protects. */
  sameOrigin: express.RequestHandler;
  /** /login, /logout, /invite/:token and /account; on the panel also /admin/api. */
  router: express.Router;
  /** Everything mounted after it needs a session with the role `panelAccess` names, and recent re-auth for settings writes. */
  guard: express.RequestHandler;
}

/**
 * Where the routes are served. The panel (tailnet only) has every account route and the console
 * after sign-in. The public app has the sign-up routes alone: /login, /logout, /invite/:token and
 * /account; a sign-in there lands on /account.
 */
export type AccountsSurface = "panel" | "public";

export interface AccountsHttpOptions {
  /** Makes invite links (on the public base URL) and sends them to the requester's own channels. */
  invites: InviteLinks;
  surface?: AccountsSurface;
  /** Origins besides the request's own host that may post: the public base URL behind the Funnel. */
  trustedOrigins?: () => readonly string[];
  /** Adds the phone check by call, the Telegram link code and the email address to /account; without it those sections do not show. */
  channels?: ChannelAccounts;
  log?: (line: string) => void;
}

const DELIVERIES: readonly string[] = ["telegram", "email"] satisfies InviteDelivery[];

export function createAccountsHttp(accounts: Accounts, options: AccountsHttpOptions): AccountsHttp {
  const { invites, channels } = options;
  const surface = options.surface ?? "panel";
  const log = options.log ?? (() => undefined);
  const trustedOrigins = () => (options.trustedOrigins?.() ?? []).map(originOf).filter((o): o is string => o !== null);
  const setSessionCookie = (res: Response, token: string) =>
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: SESSION_ABSOLUTE_MS });
  const clearSessionCookie = (res: Response) =>
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: "strict", path: "/" });
  const html = (res: Response, status: number, body: string) => res.status(status).type("html").send(body);
  const audit = (entry: Parameters<Accounts["audit"]>[0]) =>
    accounts.audit(entry).catch((err: unknown) => log(`[accounts] audit write failed: ${err instanceof Error ? err.message : String(err)}`));

  const sameOriginCheck: express.RequestHandler = (req, res, next) => {
    if (!isWrite(req) || sameOrigin(req, trustedOrigins())) return next();
    void audit({ action: "csrf", outcome: "denied", target: `${req.method} ${req.originalUrl}`, ip: req.ip ?? null, detail: { origin: req.get("origin") ?? null } });
    res.status(403).json({ error: "cross_origin", message: "This request did not come from this site." });
  };

  /** The session behind the cookie, or null after answering 401 (an HTML page load goes to the login page instead). */
  const signIn = async (req: Request, res: Response): Promise<SignedIn | null> => {
    const signedIn = await accounts.resolve(readCookie(req, SESSION_COOKIE) ?? "");
    if (signedIn) {
      res.locals.signedIn = signedIn;
      return signedIn;
    }
    if (wantsHtml(req)) res.redirect(303, `/login?next=${encodeURIComponent(req.originalUrl)}`);
    else res.status(401).json({ error: "login_required", login: "/login" });
    return null;
  };

  const roleAllows = (req: Request, res: Response, user: User, role: Role): boolean => {
    if (roleAtLeast(user.role, role)) return true;
    void audit({ action: "access", outcome: "denied", userId: user.id, target: `${req.method} ${req.originalUrl}`, ip: req.ip ?? null, detail: { needs: role } });
    if (wantsHtml(req)) html(res, 403, pages.forbiddenPage(user));
    else res.status(403).json({ error: "forbidden", needs: role });
    return false;
  };

  /** Step-up: a password or code in the last 10 minutes, or a 401 that points at the re-auth page. */
  const recentlyAuthed = (req: Request, res: Response, signedIn: SignedIn): boolean => {
    if (accounts.recentlyAuthenticated(signedIn.session)) return true;
    if (req.is("application/x-www-form-urlencoded")) res.redirect(303, "/account/reauth?next=/account");
    else res.status(401).json({ error: "reauth_required", reauth: "/account/reauth" });
    return false;
  };

  const guard: express.RequestHandler = async (req, res, next) => {
    const access = panelAccess(req.path);
    const signedIn = await signIn(req, res);
    if (!signedIn || !roleAllows(req, res, signedIn.user, access.role)) return;
    if (access.stepUpWrites && isWrite(req)) {
      if (!recentlyAuthed(req, res, signedIn)) return;
      res.on("finish", () => {
        void audit({ action: "settings.change", outcome: res.statusCode < 400 ? "ok" : "fail", userId: signedIn.user.id, target: `${req.method} ${req.originalUrl}`, ip: req.ip ?? null, detail: { status: res.statusCode } });
      });
    }
    next();
  };

  const requireSession: express.RequestHandler = async (req, res, next) => {
    if (await signIn(req, res)) next();
  };
  const requireRole =
    (role: Role): express.RequestHandler =>
    (req, res, next) => {
      if (roleAllows(req, res, signedInOf(res).user, role)) next();
    };
  const requireRecentAuth: express.RequestHandler = (req, res, next) => {
    if (!isWrite(req) || recentlyAuthed(req, res, signedInOf(res))) next();
  };

  const router = express.Router();

  router.get("/login", (req, res) => html(res, 200, pages.loginPage({ next: safeNext(req.query.next, surface) })));

  router.post("/login", ...bodies, async (req, res) => {
    const next = safeNext(field(req, "next"), surface);
    const username = field(req, "username");
    const result = await accounts.login(
      { username, password: field(req, "password"), totpCode: field(req, "totp"), replacesToken: readCookie(req, SESSION_COOKIE) },
      meta(req),
    );
    switch (result.kind) {
      case "ok":
        setSessionCookie(res, result.token);
        return res.redirect(303, next);
      case "invalid":
        return html(res, 401, pages.loginPage({ next, username, error: "The username, password or code is wrong." }));
      case "totp_required":
        return html(res, 401, pages.loginPage({ next, username, error: "Enter the code from your authenticator app." }));
      case "throttled":
        res.set("Retry-After", String(result.retryAfterSeconds));
        return html(res, 429, pages.loginPage({ next, username, error: `Too many tries. Wait ${result.retryAfterSeconds} seconds, then try again.` }));
    }
  });

  router.post("/logout", async (req, res) => {
    const token = readCookie(req, SESSION_COOKIE);
    if (token) await accounts.logout(token, meta(req), await accounts.resolve(token));
    clearSessionCookie(res);
    res.redirect(303, "/login");
  });

  router.get("/invite/:token", async (req, res) => {
    const invite = await accounts.openInvite(req.params.token);
    if (!invite) return html(res, 410, pages.inviteGonePage());
    const totp = invite.role === "admin" ? accounts.totpEnrollment(invite.phone) : null;
    html(res, 200, await pages.invitePage({ token: req.params.token, invite, totp }));
  });

  router.post("/invite/:token", ...bodies, async (req, res) => {
    const token = String(req.params.token);
    const invite = await accounts.openInvite(token);
    if (!invite) return html(res, 410, pages.inviteGonePage());
    const username = field(req, "username");
    const totpSecret = field(req, "totp_secret") || undefined;
    const again = async (status: number, error: string) =>
      html(res, status, await pages.invitePage({ token, invite, username, error, totp: totpSecret ? accounts.totpEnrollment(invite.phone, totpSecret) : null }));
    try {
      const result = await accounts.acceptInvite(token, { username, password: field(req, "password"), totpSecret, totpCode: field(req, "totp") }, meta(req));
      switch (result.kind) {
        case "ok":
          setSessionCookie(res, result.token);
          return res.redirect(303, "/account");
        case "invite_invalid":
          return html(res, 410, pages.inviteGonePage());
        case "username_taken":
          return again(409, "That username is taken. Pick another.");
        case "phone_taken":
          return again(409, "That phone number already has an account. Ask your admin.");
        case "totp_invalid":
          return again(400, "That code did not match. Check the time on your phone and try a fresh code.");
      }
    } catch (err) {
      if (err instanceof AccountInputError) return again(400, err.message);
      throw err;
    }
  });

  const account = express.Router();
  account.use(requireSession);

  const accountView = async (
    res: Response,
    status: number,
    extra: { error?: string; message?: string; inviteUrl?: string; telegramCode?: { code: string; expiresAt: Date } } = {},
  ) => {
    const { user, session } = signedInOf(res);
    html(
      res,
      status,
      pages.accountPage({
        user,
        currentSessionId: session.id,
        sessions: await accounts.listSessions(user),
        users: roleAtLeast(user.role, "admin") ? await accounts.listUsers() : null,
        channels: channels
          ? { canCallCodes: channels.canCallCodes, canSendEmail: channels.canSendEmail, waitingEmail: await channels.waitingEmail(user) }
          : null,
        consoleLink: surface === "panel",
        ...extra,
      }),
    );
  };
  const refreshed = async (req: Request, res: Response) => {
    res.locals.signedIn = await accounts.resolve(readCookie(req, SESSION_COOKIE) ?? "");
  };

  account.get("/", (_req, res) => accountView(res, 200));

  account.get("/reauth", (req, res) => html(res, 200, pages.reauthPage({ next: safeNext(req.query.next, surface), user: signedInOf(res).user })));

  account.post("/reauth", ...bodies, async (req, res) => {
    const next = safeNext(field(req, "next"), surface);
    const result = await accounts.reauth(signedInOf(res), { password: field(req, "password"), totpCode: field(req, "totp") }, meta(req));
    if (result.kind === "ok") return res.redirect(303, next);
    if (result.kind === "throttled") res.set("Retry-After", String(result.retryAfterSeconds));
    html(res, result.kind === "throttled" ? 429 : 401, pages.reauthPage({ next, user: signedInOf(res).user, error: "That did not match." }));
  });

  account.post("/password", ...bodies, async (req, res) => {
    try {
      const result = await accounts.changePassword(signedInOf(res), { current: field(req, "current"), next: field(req, "next") }, meta(req));
      if (result.kind === "ok") return accountView(res, 200, { message: "Password changed. Your other sessions were signed out." });
      return accountView(res, result.kind === "throttled" ? 429 : 401, { error: "The current password is wrong." });
    } catch (err) {
      if (err instanceof AccountInputError) return accountView(res, 400, { error: err.message });
      throw err;
    }
  });

  account.post("/totp", async (_req, res) => {
    html(res, 200, await pages.totpSetupPage(accounts.totpEnrollment(signedInOf(res).user.username)));
  });

  account.post("/totp/confirm", ...bodies, async (req, res) => {
    const secret = field(req, "totp_secret");
    if (await accounts.enableTotp(signedInOf(res), { secret, code: field(req, "totp") }, meta(req))) {
      await refreshed(req, res);
      return accountView(res, 200, { message: "Authenticator on. Sign-ins now ask for its code." });
    }
    html(res, 400, await pages.totpSetupPage({ ...accounts.totpEnrollment(signedInOf(res).user.username, secret), error: "That code did not match. Try a fresh one." }));
  });

  account.post("/totp/disable", ...bodies, async (req, res) => {
    const result = await accounts.disableTotp(signedInOf(res), field(req, "totp"), meta(req));
    if (result.kind === "ok") {
      await refreshed(req, res);
      return accountView(res, 200, { message: "Authenticator off." });
    }
    if (result.kind === "required") return accountView(res, 403, { error: "Your role requires an authenticator." });
    accountView(res, result.kind === "throttled" ? 429 : 401, { error: "That code did not match." });
  });

  account.post("/phone", ...bodies, async (req, res) => {
    try {
      if (!(await accounts.changePhone(signedInOf(res), field(req, "phone"), meta(req)))) {
        return accountView(res, 409, { error: "That number belongs to another account." });
      }
      await refreshed(req, res);
      accountView(res, 200, { message: "Phone saved. It is checked by a call before the agent trusts it." });
    } catch (err) {
      if (err instanceof AccountInputError) return accountView(res, 400, { error: err.message });
      throw err;
    }
  });

  if (channels) {
    account.post("/phone/verify", async (req, res) => {
      const result = await channels.startPhoneCheck(signedInOf(res).user, meta(req));
      switch (result.kind) {
        case "calling":
          return accountView(res, 200, { message: "Calling your phone now. Type the 6-digit code it reads out below. It works for 10 minutes." });
        case "no_phone":
          return accountView(res, 400, { error: "Save a phone number first. (Calls cannot be placed when Vapi is not set up.)" });
        case "throttled":
          res.set("Retry-After", String(result.retryAfterSeconds));
          return accountView(res, 429, { error: `That number was called 3 times this hour. Try again in ${Math.ceil(result.retryAfterSeconds / 60)} minutes.` });
        case "call_failed":
          return accountView(res, 502, { error: "The call could not be placed. Check the number, then try again." });
      }
    });

    account.post("/phone/confirm", ...bodies, async (req, res) => {
      const result = await channels.confirmPhone(signedInOf(res).user, field(req, "code"), meta(req));
      if (result === "verified") {
        await refreshed(req, res);
        return accountView(res, 200, { message: "Phone verified. Calls from it now reach your agent." });
      }
      const errors = {
        wrong_code: [401, "That code did not match. Check it and try again."],
        no_check: [410, "That code expired or was used. Get a new call."],
        too_many_tries: [429, "Too many wrong codes. Get a new call."],
      } as const;
      const [status, error] = errors[result];
      accountView(res, status, { error });
    });

    account.post("/telegram/code", async (req, res) => {
      accountView(res, 200, { telegramCode: await channels.telegramCode(signedInOf(res).user, meta(req)) });
    });

    account.post("/telegram/unlink", async (req, res) => {
      const ok = await channels.unlinkTelegram(signedInOf(res).user, meta(req));
      await refreshed(req, res);
      accountView(res, ok ? 200 : 409, ok ? { message: "Telegram unlinked. That chat no longer reaches your agent." } : { error: "No Telegram chat is linked." });
    });

    account.post("/email", ...bodies, async (req, res) => {
      try {
        const result = await channels.startEmailChange(signedInOf(res).user, field(req, "email"), meta(req));
        switch (result.kind) {
          case "sent":
            return accountView(res, 200, { message: `We sent a link to ${result.email}. Open it within 24 hours to use that address.` });
          case "no_mail":
            return accountView(res, 503, { error: "Email is not set up on this server." });
          case "taken":
            return accountView(res, 409, { error: "That address belongs to another account." });
          case "throttled":
            res.set("Retry-After", String(result.retryAfterSeconds));
            return accountView(res, 429, { error: `You changed your email 3 times this hour. Try again in ${Math.ceil(result.retryAfterSeconds / 60)} minutes.` });
          case "send_failed":
            return accountView(res, 502, { error: "The email could not be sent. Check the address, then try again." });
        }
      } catch (err) {
        if (err instanceof AccountInputError) return accountView(res, 400, { error: err.message });
        throw err;
      }
    });

    account.post("/email/remove", async (req, res) => {
      const ok = await channels.removeEmail(signedInOf(res).user, meta(req));
      await refreshed(req, res);
      accountView(res, ok ? 200 : 409, ok ? { message: "Email address removed." } : { error: "No email address is set." });
    });

    // The confirm link works without a session: the token alone names the user and the address.
    // A GET only shows a button, so a mail scanner that fetches links does not confirm anything.
    router.get("/account/email/confirm/:token", (req, res) => html(res, 200, pages.confirmEmailPage({ token: req.params.token })));
    router.post("/account/email/confirm/:token", async (req, res) => {
      const result = await channels.confirmEmail(String(req.params.token), meta(req));
      if (result.kind === "confirmed") return html(res, 200, pages.emailConfirmedPage(result.email));
      html(res, result.kind === "taken" ? 409 : 410, pages.emailNotConfirmedPage(result.kind));
    });
  }

  account.post("/sessions/:id/revoke", async (req, res) => {
    const signedIn = signedInOf(res);
    await accounts.revokeSession(signedIn, req.params.id, meta(req));
    if (req.params.id === signedIn.session.id) {
      clearSessionCookie(res);
      return res.redirect(303, "/login");
    }
    accountView(res, 200, { message: "Session revoked." });
  });

  /** `deliver` empty: the link is shown on this page. telegram or email: it goes to the requester's own. */
  account.post("/invite", ...bodies, requireRole("admin"), requireRecentAuth, async (req, res) => {
    const deliver = field(req, "deliver");
    const input = { role: field(req, "role") || "member", phone: field(req, "phone") };
    try {
      if (DELIVERIES.includes(deliver)) {
        const sent = await invites.send(signedInOf(res).user.id, { ...input, deliver: deliver as InviteDelivery }, "panel", meta(req));
        if (sent.kind === "refused") return accountView(res, 400, { error: sent.reason });
        return accountView(res, 200, { message: `Invite for ${sent.phone} (${sent.role}) sent to your ${sent.to === "telegram" ? "Telegram" : "email"}. It works once, for 7 days.` });
      }
      const { url } = await invites.create(signedInOf(res).user, input, "panel", meta(req));
      accountView(res, 200, { inviteUrl: url });
    } catch (err) {
      if (err instanceof AccountInputError) return accountView(res, 400, { error: err.message });
      throw err;
    }
  });

  router.use("/account", account);

  const admin = express.Router();
  admin.use(requireSession, requireRole("admin"), requireRecentAuth, express.json({ limit: "16kb" }));

  admin.get("/users", async (_req, res) => {
    res.json({ users: (await accounts.listUsers()).map(userJson) });
  });

  admin.post("/invites", async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { url, invite } = await invites.create(signedInOf(res).user, { role: body.role, phone: body.phone }, "panel", meta(req));
      res.status(201).json({
        url,
        role: invite.role,
        phone: invite.phone,
        expiresAt: invite.expiresAt.toISOString(),
      });
    } catch (err) {
      if (err instanceof AccountInputError) return res.status(400).json({ error: err.message, field: err.field });
      throw err;
    }
  });

  const managed = (result: Awaited<ReturnType<Accounts["disable"]>>, res: Response) => {
    if (result.kind === "ok") return res.json({ user: userJson(result.user) });
    if (result.kind === "not_found") return res.status(404).json({ error: "No such user." });
    res.status(403).json({ error: result.reason });
  };

  admin.post("/users/:id/disable", async (req, res) => {
    managed(await accounts.disable(signedInOf(res).user, req.params.id, meta(req)), res);
  });

  admin.put("/users/:id/role", async (req, res) => {
    try {
      managed(await accounts.setRole(signedInOf(res).user, req.params.id, (req.body as { role?: unknown } | undefined)?.role, meta(req)), res);
    } catch (err) {
      if (err instanceof AccountInputError) return res.status(400).json({ error: err.message, field: err.field });
      throw err;
    }
  });

  if (surface === "panel") router.use("/admin/api", admin);

  return { sameOrigin: sameOriginCheck, router, guard };
}
