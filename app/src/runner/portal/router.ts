import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response, type Router } from "express";
import type { Engine } from "../../adapters/engine/Engine";
import type { HandoffRecord } from "../../model/types";
import type { HandoffManager } from "../handoff";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const portalHtmlPath = path.join(currentDir, "public", "portal.html");

/** Dependencies required to serve the human verification portal router. */
export interface PortalRouterDeps {
  /**
   * The hand-off manager and browser of the user whose task the token belongs to, or null. The
   * portal has no session: the token is the boundary that names the user.
   */
  forToken(token: string): Promise<{ handoffs: HandoffManager; engine: Engine } | null>;
  onResolved?: (handoff: HandoffRecord) => void | Promise<void>;
}

function extractToken(req: Request): string | undefined {
  const fromHeader = req.headers["x-portal-token"];
  if (typeof fromHeader === "string" && fromHeader.trim()) {
    return fromHeader.trim();
  }
  const fromQuery = req.query?.token;
  if (typeof fromQuery === "string" && fromQuery.trim()) {
    return fromQuery.trim();
  }
  if (typeof req.url === "string" && req.url.includes("?")) {
    try {
      const parsed = new URL(req.url, "http://127.0.0.1");
      const token = parsed.searchParams.get("token")?.trim();
      if (token) return token;
    } catch {
      // Ignore malformed request URL.
    }
  }
  return undefined;
}

/**
 * Express router serving the one-time verification portal UI, live browser
 * viewport stream, and direct credential input forwarding without logging secrets.
 */
export function createPortalRouter(deps: PortalRouterDeps): Router {
  const router = express.Router();
  router.use(express.json({ limit: "64kb" }));

  const requireToken = async (
    req: Request,
    res: Response
  ): Promise<{ token: string; verified: HandoffRecord; handoffs: HandoffManager; engine: Engine } | null> => {
    const token = extractToken(req);
    const owner = token ? await deps.forToken(token) : null;
    const verified = owner ? await owner.handoffs.verifyToken(token) : null;
    if (!owner || !verified || !token) {
      res.status(403).json({
        error: "Verification session is not active or token is invalid.",
      });
      return null;
    }
    return { token, verified, handoffs: owner.handoffs, engine: owner.engine };
  };

  router.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(portalHtmlPath);
  });

  router.get("/status", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;

    let url = auth.verified.url;
    let viewport = { width: 1280, height: 720 };
    try {
      url = await auth.engine.url();
    } catch {
      // Keep last known URL.
    }
    if (auth.engine.viewport) {
      try {
        viewport = await auth.engine.viewport();
      } catch {
        // Keep default viewport.
      }
    }

    res.setHeader("Cache-Control", "no-store");
    res.json({
      active: true,
      handoffId: auth.verified.id,
      reason: auth.verified.reason,
      url,
      viewport,
    });
  });

  router.get("/frame", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    if (!auth.engine.screenshotBuffer) {
      res
        .status(501)
        .json({ error: "Engine does not support live portal frames." });
      return;
    }

    try {
      const [png, viewport, currentUrl] = await Promise.all([
        auth.engine.screenshotBuffer(),
        auth.engine.viewport
          ? auth.engine.viewport()
          : Promise.resolve({ width: 1280, height: 720 }),
        auth.engine.url().catch(() => auth.verified.url),
      ]);
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Viewport-Width", String(viewport.width));
      res.setHeader("X-Viewport-Height", String(viewport.height));
      res.setHeader("X-Page-Url", currentUrl);
      res.send(png);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Failed to capture frame",
      });
    }
  });

  router.post("/click", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    if (!auth.engine.mouseClick) {
      res.status(501).json({ error: "Engine does not support mouseClick." });
      return;
    }

    const x = Number(req.body?.x);
    const y = Number(req.body?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      res
        .status(400)
        .json({ error: "Numeric x and y coordinates are required." });
      return;
    }

    try {
      await auth.engine.mouseClick(x, y);
      res.json({ ok: true });
    } catch (err) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : "Click failed" });
    }
  });

  router.post("/scroll", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    if (!auth.engine.mouseWheel) {
      res.status(501).json({ error: "Engine does not support mouseWheel." });
      return;
    }

    const deltaY = Number(req.body?.deltaY);
    if (!Number.isFinite(deltaY)) {
      res.status(400).json({ error: "Numeric deltaY is required." });
      return;
    }

    try {
      await auth.engine.mouseWheel(deltaY);
      res.json({ ok: true });
    } catch (err) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : "Scroll failed" });
    }
  });

  router.post("/type", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    if (!auth.engine.insertText) {
      res.status(501).json({ error: "Engine does not support insertText." });
      return;
    }

    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const submit = req.body?.submit === true;
    if (!text) {
      res.status(400).json({ error: "Non-empty text is required." });
      return;
    }

    try {
      // Never log typed text — may contain passwords, card numbers, or OTPs.
      await auth.engine.insertText(text);
      if (submit && auth.engine.pressKey) {
        await auth.engine.pressKey("Enter");
      }
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: "Typing into page failed" });
    }
  });

  router.post("/key", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    if (!auth.engine.pressKey) {
      res.status(501).json({ error: "Engine does not support pressKey." });
      return;
    }

    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    if (!key) {
      res.status(400).json({ error: "Key name is required." });
      return;
    }

    try {
      await auth.engine.pressKey(key);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Key press failed",
      });
    }
  });

  router.post("/nav", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    const action = req.body?.action;

    try {
      if (action === "back" && auth.engine.goBack) {
        await auth.engine.goBack();
      } else if (action === "reload" && auth.engine.reload) {
        await auth.engine.reload();
      } else {
        res.status(400).json({ error: "Unsupported navigation action." });
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "Navigation failed",
      });
    }
  });

  router.post("/resume", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    const resolved = await auth.handoffs.resolveByToken(auth.token, "resumed");
    if (resolved && deps.onResolved) {
      await deps.onResolved(resolved);
    }
    res.json({ ok: Boolean(resolved) });
  });

  router.post("/cancel", async (req, res) => {
    const auth = await requireToken(req, res);
    if (!auth) return;
    const resolved = await auth.handoffs.resolveByToken(
      auth.token,
      "cancelled"
    );
    if (resolved && deps.onResolved) {
      await deps.onResolved(resolved);
    }
    res.json({ ok: Boolean(resolved) });
  });

  router.get("/:token", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(portalHtmlPath);
  });

  return router;
}
