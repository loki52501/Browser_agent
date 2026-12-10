import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Request, Response, Router } from "express";
import type { Store } from "../model/store/Store";
import type { ApprovalRecord } from "../model/types";
import type { AuthService } from "./Auth";

/** Dependencies for {@link createApprovalRouter}. */
export interface ApprovalRouterOptions {
  /**
   * The approval service and store of the user whose task the token belongs to, or null. The
   * page has no session: the token is the boundary that names the user.
   */
  forToken(rawToken: string): Promise<{ auth: AuthService; store: Store } | null>;
  onResolved?: (approval: ApprovalRecord) => void | Promise<void>;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const approveHtmlPath = path.join(currentDir, "public", "approve.html");

let cachedTemplate: string | null = null;

function loadApproveTemplate(): string {
  if (cachedTemplate === null) {
    cachedTemplate = fs.readFileSync(approveHtmlPath, "utf8");
  }
  return cachedTemplate;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function extractQueryToken(req: Request): string | undefined {
  if (req.query && typeof req.query.token === "string") {
    return req.query.token;
  }
  const rawUrl = req.originalUrl || req.url;
  if (!rawUrl) {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return parsed.searchParams.get("token") ?? undefined;
  } catch {
    return undefined;
  }
}

function extractHeaderToken(req: Request): string | undefined {
  if (typeof req.get === "function") {
    return req.get("x-approval-token");
  }
  const raw = req.headers["x-approval-token"];
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return undefined;
}

function extractToken(req: Request): string {
  const bodyToken =
    req.body && typeof req.body === "object" && typeof req.body.token === "string"
      ? req.body.token
      : undefined;
  const queryToken = extractQueryToken(req);
  const headerToken = extractHeaderToken(req);
  return (bodyToken ?? queryToken ?? headerToken ?? "").trim();
}

function setNoStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
}

function toSafeApprovalView(approval: ApprovalRecord) {
  return {
    approvalId: approval.id,
    taskId: approval.taskId,
    level: approval.level,
    status: approval.status,
    site: approval.site,
    summary: approval.summary,
    failedAttempts: approval.failedAttempts,
    expiresAt: approval.expiresAt,
    resolvedAt: approval.resolvedAt,
  };
}

function renderApprovalHtml(approval: ApprovalRecord): string {
  const template = loadApproveTemplate();
  const levelLabel =
    approval.level === "full" ? "Full Verification" : "One-Tap Approval";
  return template
    .replace("{{LEVEL_BADGE}}", escapeHtml(levelLabel))
    .replace("{{STATUS_BADGE}}", escapeHtml(approval.status))
    .replace("{{SITE}}", escapeHtml(approval.site))
    .replace("{{SUMMARY}}", escapeHtml(approval.summary))
    .replace("{{APPROVAL_BOOTSTRAP_JSON}}", escapeScriptJson(toSafeApprovalView(approval)));
}

/**
 * Creates an Express router for `/approve/:id` web approvals.
 * Requires a valid single-use `rawToken` on every route and sets `Cache-Control: no-store`.
 */
export function createApprovalRouter(options: ApprovalRouterOptions): Router {
  const { forToken, onResolved } = options;
  const router = express.Router();

  router.use((_req, res, next) => {
    setNoStore(res);
    next();
  });
  router.use(express.json({ limit: "16kb" }));
  router.use(express.urlencoded({ extended: false, limit: "16kb" }));

  async function authenticateRequest(
    req: Request
  ): Promise<{ rawToken: string; approval: ApprovalRecord; auth: AuthService; store: Store } | null> {
    const approvalId = String(req.params.id ?? "").trim();
    const rawToken = extractToken(req);
    if (!approvalId || !rawToken) {
      return null;
    }
    const owner = await forToken(rawToken);
    const approval = owner ? await owner.auth.verifyApprovalPageToken(rawToken) : null;
    if (!owner || !approval || approval.id !== approvalId) {
      return null;
    }
    return { rawToken, approval, auth: owner.auth, store: owner.store };
  }

  router.get("/:id", async (req, res) => {
    setNoStore(res);
    const authed = await authenticateRequest(req);
    if (!authed) {
      res
        .status(403)
        .type("text/html; charset=utf-8")
        .send("<!doctype html><html><body><h1>403 Forbidden</h1><p>Invalid or missing approval token.</p></body></html>");
      return;
    }

    res.status(200).type("text/html; charset=utf-8").send(renderApprovalHtml(authed.approval));
  });

  router.get("/:id/status", async (req, res) => {
    setNoStore(res);
    const authed = await authenticateRequest(req);
    if (!authed) {
      res.status(403).json({ error: "Invalid or missing approval token" });
      return;
    }

    res.status(200).json(toSafeApprovalView(authed.approval));
  });

  router.post("/:id/decision", async (req, res) => {
    setNoStore(res);
    const authed = await authenticateRequest(req);
    if (!authed) {
      res
        .status(403)
        .json({ ok: false, error: "Invalid or missing approval token" });
      return;
    }

    const body =
      req.body && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : {};
    const decision = body.decision;
    if (decision !== "approve" && decision !== "deny") {
      res
        .status(400)
        .json({ ok: false, status: authed.approval.status, error: "Invalid decision" });
      return;
    }

    const result = await authed.auth.submitApprovalDecision({
      approvalId: authed.approval.id,
      rawToken: authed.rawToken,
      decision,
      passcode: typeof body.passcode === "string" ? body.passcode : undefined,
      secondFactorCode:
        typeof body.secondFactorCode === "string"
          ? body.secondFactorCode
          : undefined,
      useFallbackEmailCode: body.useFallbackEmailCode === true,
    });

    if (result.status !== "pending" && onResolved) {
      const updated =
        (await authed.store.approvals.get(authed.approval.id)) ?? {
          ...authed.approval,
          status: result.status,
        };
      await onResolved(updated);
    }

    if (result.ok) {
      res.status(200).json({ ok: true, status: result.status });
      return;
    }

    const httpStatus =
      result.status === "locked"
        ? 423
        : result.status === "expired"
          ? 410
          : result.status === "pending"
            ? 401
            : 409;
    res.status(httpStatus).json({
      ok: false,
      status: result.status,
      error: result.error ?? "Approval failed",
    });
  });

  router.post("/:id/email-code", async (req, res) => {
    setNoStore(res);
    const authed = await authenticateRequest(req);
    if (!authed) {
      res
        .status(403)
        .json({ sent: false, error: "Invalid or missing approval token" });
      return;
    }

    const result = await authed.auth.sendEmailFallbackCode(authed.approval.id);
    if (!result.sent) {
      res.status(400).json({
        sent: false,
        error: result.error ?? "Unable to send fallback email code",
      });
      return;
    }

    res.status(200).json({
      sent: true,
      maskedRecipient: result.maskedRecipient,
    });
  });

  return router;
}
