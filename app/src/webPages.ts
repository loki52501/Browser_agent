import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

/**
 * The console (/), CATScan (/monitor) and Settings (/settings): the app/web build, for the private
 * panel port only. Their /api routes are not pages, so they fall through to the API routers.
 * Without a build, / falls through to the old panel and the other two answer 503.
 */
export function mountWebPages(app: express.Express, warn: (line: string) => void): void {
  const webDist = fileURLToPath(new URL("../web/dist", import.meta.url));
  const webPages = /^\/(monitor|settings)(?!\/api(\/|$))(\/.*)?$/;
  if (fs.existsSync(path.join(webDist, "index.html"))) {
    app.use("/monitor", express.static(webDist, { index: false, maxAge: "1h" }));
    app.get(["/", webPages], (_req, res) => res.sendFile("index.html", { root: webDist }));
    return;
  }
  warn("[web] The console and CATScan are not built, so / shows the old panel and /monitor and /settings show a notice. Run `npm run build:web` in app/, then restart.");
  app.get(webPages, (_req, res) => {
    res.status(503).type("text/plain").send("CATScan is not built yet. Run `npm run build:web` in app/, then restart the app.\n");
  });
}
