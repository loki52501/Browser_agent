import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { RateLimitSnapshot } from "../accounts/securityApi";

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};

export function securityHeaders(): RequestHandler {
  return (_req, res, next) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    res.removeHeader("X-Powered-By");
    next();
  };
}

export interface RateRule {
  prefix: string;
  methods?: readonly string[];
  perMinute: number;
}

const MAX_IPS_COUNTED = 1000;

/** The 429s a rate limit answered since this process started, for the Security page. In memory, like the limit. */
export class RateLimitCounter {
  readonly since: number;
  private total = 0;
  private readonly byRule = new Map<string, number>();
  private readonly byIp = new Map<string, number>();

  constructor(now: () => number = Date.now) {
    this.since = now();
  }

  record(rule: RateRule, ip: string): void {
    this.total += 1;
    const name = `${rule.methods?.join(",") ?? "any"} ${rule.prefix}`;
    this.byRule.set(name, (this.byRule.get(name) ?? 0) + 1);
    if (this.byIp.has(ip) || this.byIp.size < MAX_IPS_COUNTED) this.byIp.set(ip, (this.byIp.get(ip) ?? 0) + 1);
  }

  snapshot(topIps = 10): RateLimitSnapshot {
    const desc = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]);
    return {
      since: this.since,
      total: this.total,
      byRule: desc(this.byRule).map(([rule, count]) => ({ rule, count })),
      byIp: desc(this.byIp).slice(0, topIps).map(([ip, count]) => ({ ip, count })),
    };
  }
}

/** Fixed one-minute windows per client IP and rule. In memory: one process serves the public port. */
export function rateLimit(rules: readonly RateRule[], now: () => number = Date.now, counter?: RateLimitCounter): RequestHandler {
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();
  return (req: Request, res: Response, next: NextFunction) => {
    const rule = rules.find(
      (r) => req.path.startsWith(r.prefix) && (!r.methods || r.methods.includes(req.method))
    );
    if (!rule) return next();
    const t = now();
    if (t - lastSweep > 60_000) {
      for (const [k, w] of windows) if (t - w.start >= 60_000) windows.delete(k);
      lastSweep = t;
    }
    const key = `${rule.prefix}|${rule.methods?.join(",") ?? "*"}|${req.ip ?? "unknown"}`;
    const w = windows.get(key);
    if (!w || t - w.start >= 60_000) {
      windows.set(key, { start: t, count: 1 });
      return next();
    }
    w.count += 1;
    if (w.count > rule.perMinute) {
      counter?.record(rule, req.ip ?? "unknown");
      res.setHeader("Retry-After", String(Math.ceil((w.start + 60_000 - t) / 1000)));
      res.status(429).json({ error: "too many requests" });
      return;
    }
    next();
  };
}

export const PUBLIC_RATE_RULES: readonly RateRule[] = [
  { prefix: "/approve", methods: ["POST"], perMinute: 20 },
  { prefix: "/approve", perMinute: 120 },
  { prefix: "/portal", perMinute: 900 },
  // Sign-up and account pages: password guesses also back off per username and IP (Accounts.login).
  { prefix: "/login", methods: ["POST"], perMinute: 10 },
  { prefix: "/invite", methods: ["POST"], perMinute: 10 },
  { prefix: "/invite", perMinute: 60 },
  { prefix: "/account", methods: ["POST"], perMinute: 20 },
  { prefix: "/", perMinute: 600 },
];
