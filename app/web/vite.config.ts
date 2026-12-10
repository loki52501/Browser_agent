import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** The app serves this build at /, /monitor and /settings; in dev, / and /settings get the same page. */
const settingsPage: Plugin = {
  name: "settings-page",
  configureServer(server) {
    server.middlewares.use((req, _res, next) => {
      if (req.url && /^\/(settings(\/(?!api)|$|\?)|$|\?)/.test(req.url)) req.url = "/monitor/";
      next();
    });
  },
};

const panel = process.env.PANEL_URL ?? "http://127.0.0.1:4200";

export default defineConfig({
  base: "/monitor/",
  plugins: [react(), settingsPage],
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 900 },
  server: {
    port: 5174,
    proxy: { "/monitor/api": panel, "/settings/api": panel, "/api": panel, "/events": panel, "/legacy": panel },
  },
});
