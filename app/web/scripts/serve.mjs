// Serves web/dist the way the panel app does (/monitor and /settings), for looking at a build
// without starting the app. Usage: node scripts/serve.mjs [port] [build folder, default dist]
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

/** A build folder of app/web: dist (the app's, live data) or dist-mock (npm run build:mock). */
export const buildDir = (name) => fileURLToPath(new URL(`../${name}/`, import.meta.url));
const port = Number(process.argv[2] ?? process.env.PORT ?? 5190);
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" };

export function startServer(p = port, root = buildDir("dist")) {
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
    if (!/^\/(monitor|settings)(\/|$)/.test(path)) {
      res.writeHead(302, { location: "/monitor" }).end();
      return;
    }
    const rel = path.startsWith("/monitor/") ? normalize(path.slice("/monitor/".length)) : "";
    const file = rel && !rel.startsWith("..") ? join(root, rel) : join(root, "index.html");
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      const body = await readFile(join(root, "index.html"));
      res.writeHead(200, { "content-type": "text/html" }).end(body);
    }
  });
  return new Promise((resolve) => server.listen(p, "127.0.0.1", () => resolve(server)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await startServer(port, buildDir(process.argv[3] ?? "dist"));
  console.log(`CATScan build at http://127.0.0.1:${port}/monitor`);
}
