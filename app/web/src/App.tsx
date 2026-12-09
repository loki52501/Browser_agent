import { useEffect, type ReactNode } from "react";
import { Shell } from "./components/Shell";
import { Empty } from "./components/ui";
import { PRODUCT } from "./lib/domain";
import { href, Link, useLocation } from "./lib/router";
import { Channels } from "./screens/Channels";
import { Console } from "./screens/Console";
import { Models } from "./screens/Models";
import { Overview } from "./screens/Overview";
import { ScriptPage, Scripts } from "./screens/Scripts";
import { Settings } from "./screens/Settings";
import { Store } from "./screens/Store";
import { System } from "./screens/System";
import { Tools } from "./screens/Tools";
import { TracePage } from "./screens/Trace";
import { Security } from "./screens/Security";
import { Traces } from "./screens/Traces";

/** The route table: an address pattern, its page title, and the screen. */
const ROUTES: Array<{ pattern: RegExp; title: string; render: (m: RegExpMatchArray) => ReactNode }> = [
  { pattern: /^\/$/, title: PRODUCT.console, render: () => <Console /> },
  { pattern: /^\/monitor$/, title: "Overview", render: () => <Overview /> },
  { pattern: /^\/monitor\/traces$/, title: "Traces", render: () => <Traces /> },
  { pattern: /^\/monitor\/traces\/([^/]+)$/, title: "Trace", render: (m) => <TracePage id={decodeURIComponent(m[1]!)} /> },
  { pattern: /^\/monitor\/models$/, title: "Models", render: () => <Models /> },
  { pattern: /^\/monitor\/tools$/, title: "Tools", render: () => <Tools /> },
  { pattern: /^\/monitor\/scripts$/, title: "Scripts", render: () => <Scripts /> },
  { pattern: /^\/monitor\/scripts\/([^/]+)$/, title: "Script", render: (m) => <ScriptPage id={decodeURIComponent(m[1]!)} /> },
  { pattern: /^\/monitor\/channels$/, title: "Channels", render: () => <Channels /> },
  { pattern: /^\/monitor\/store$/, title: "Store", render: () => <Store /> },
  { pattern: /^\/monitor\/system$/, title: "System", render: () => <System /> },
  { pattern: /^\/monitor\/security$/, title: "Security", render: () => <Security /> },
  { pattern: /^\/settings$/, title: "Settings", render: () => <Settings /> },
];

export function App() {
  const loc = useLocation();
  const route = ROUTES.map((r) => ({ r, m: loc.path.match(r.pattern) })).find((x) => x.m);
  useEffect(() => {
    document.title = !route ? PRODUCT.monitor : route.r.title === PRODUCT.console ? PRODUCT.console : `${route.r.title} · ${PRODUCT.monitor}`;
  }, [route?.r.title]);
  return (
    <Shell>
      {route ? (
        route.r.render(route.m!)
      ) : (
        <Empty title="No screen at this address">
          <Link to={href("/monitor")}>Go to the overview</Link>
        </Empty>
      )}
    </Shell>
  );
}
