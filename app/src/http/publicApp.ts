import express from "express";
import type { AccountsHttp } from "../accounts/http";
import { PUBLIC_RATE_RULES, RateLimitCounter, rateLimit, securityHeaders } from "./guards";

/** The account paths the public app serves; the CSRF check guards exactly these. */
export const PUBLIC_ACCOUNT_PATHS = ["/login", "/logout", "/invite", "/account"];

export interface PublicAppParts {
  rateHits?: RateLimitCounter;
  now?: () => number;
  /** /approve/:id and /portal/:token: the token in the link names the task. */
  approvals: express.Handler;
  portal: express.Handler;
  /** The accounts routes built with `surface: "public"`. */
  accounts: AccountsHttp;
  /** The Vapi webhook (POST /vapi), when a secret is set. */
  vapi?: express.Handler;
  /** The OpenAI Live webhook (POST /openai/voice), which needs the raw body, so it goes before any body parser. */
  voice?: express.Handler;
}

/**
 * The app on the public port (Tailscale Funnel): approval and portal pages, sign-up and the
 * account page, and the phone webhook. Every other path, the whole panel included, is a 404 here.
 */
export function createPublicApp(parts: PublicAppParts): express.Express {
  const app = express();
  // Behind the Funnel every request arrives from loopback; the client is in X-Forwarded-For.
  app.set("trust proxy", "loopback");
  app.use(securityHeaders(), rateLimit(PUBLIC_RATE_RULES, parts.now ?? Date.now, parts.rateHits));
  app.use("/approve", parts.approvals);
  app.use("/portal", parts.portal);
  if (parts.voice) app.use(parts.voice);
  // The webhook carries no Origin, so the CSRF check covers the account paths only.
  app.use(PUBLIC_ACCOUNT_PATHS, parts.accounts.sameOrigin);
  app.use(parts.accounts.router);
  if (parts.vapi) app.use(parts.vapi);
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });
  return app;
}
