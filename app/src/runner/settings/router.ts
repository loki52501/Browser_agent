/**
 * The settings API under /settings/api (shapes in monitor/api.ts). Mounted on the panel app
 * (port 4200) only, never on the public app (port 4300). No response carries an API key.
 */
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { parseLimits, parseProviderInput, parseRoles, parseTestRequest, parseTimeZone, SettingsError } from "./parse";
import type { ModelSettingsService } from "./service";

export function createSettingsRouter(settings: ModelSettingsService, log: (line: string) => void = () => undefined): Router {
  const router = express.Router();
  router.use(express.json({ limit: "256kb" }));

  const handle =
    (fn: (req: Request<{ id: string }>) => unknown, status = 200) =>
    async (req: Request<{ id: string }>, res: Response) => {
      try {
        res.status(status).json(await fn(req));
      } catch (err) {
        if (err instanceof SettingsError) {
          res.status(err.status).json({ error: err.message, ...(err.field ? { field: err.field } : {}) });
          return;
        }
        log(`[settings] ${req.method} ${req.originalUrl} failed: ${err instanceof Error ? err.message : String(err)}`);
        res.status(500).json({ error: "The settings could not be saved; the server log has the reason." });
      }
    };

  router.get("/", handle(() => settings.view()));
  router.post("/providers", handle((req) => settings.createProvider(parseProviderInput(req.body)), 201));
  router.put("/providers/:id", handle((req) => settings.updateProvider(req.params.id, parseProviderInput(req.body))));
  router.delete(
    "/providers/:id",
    handle(async (req) => {
      await settings.deleteProvider(req.params.id);
      return { ok: true };
    }),
  );
  router.post("/providers/:id/test", handle((req) => settings.testProvider(req.params.id, parseTestRequest(req.body).model)));
  router.put("/roles", handle((req) => settings.setRoles(parseRoles(req.body))));
  router.put("/limits", handle((req) => settings.setLimits(parseLimits(req.body))));
  router.put("/timezone", handle((req) => settings.setTimeZone(parseTimeZone(req.body))));

  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if ((err as { type?: string }).type === "entity.parse.failed") {
      res.status(400).json({ error: "The body is not valid JSON." });
      return;
    }
    next(err);
  });
  return router;
}
