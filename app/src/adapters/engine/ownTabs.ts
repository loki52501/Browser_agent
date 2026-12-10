import type { NewTabReport, OwnTabView, Step, StepOutcome, TabView } from "../../model/types";
import type { PageTarget } from "./cdpBrowser";
import { decideNewTab, isBlank } from "./newTab";

type CliResult = { code: number; stdout: string; stderr: string };

/** What OwnTabs needs from the engine. */
export interface TabPort {
  /** One agent-browser command for this session (queued like every other). */
  cli(args: string[]): Promise<CliResult>;
  /** Every page of the browser, with the tab each was opened from. */
  targets(): Promise<PageTarget[]>;
  /** The session now drives `targetId` (keep it live, group it, drop page caches). */
  moved(targetId: string): Promise<void>;
  /** The gate: why a URL may not be opened, or null. */
  refuse(url: string): string | null;
  log(line: string): void;
  /** How long a new tab may stay about:blank before it is closed. */
  blankWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** The tab a step runs in, read before it runs. */
export interface TabWatch {
  targetId: string;
  url: string;
}

interface OwnTab {
  n: number;
  targetId: string;
  openerId: string | null;
}

/** Tabs kept open per session; taking one more closes the oldest tab it opened and is not in. */
export const MAX_OWN_TABS = 4;
const BLANK_POLL_MS = 150;

/**
 * The tabs one engine session owns: the tab it started in, and the tabs its steps opened and it
 * kept. A tab is the session's only when it started there or its opener is one of its tabs, so
 * tabs other sessions (or the owner) opened are never switched to or closed.
 */
export class OwnTabs {
  private tabs: OwnTab[] = [];
  private current: string | null = null;
  private nextN = 1;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly port: TabPort) {
    this.sleep = port.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Forget every tab (the browser is gone, or the session bound a fresh tab). */
  reset(): void {
    this.tabs = [];
    this.current = null;
  }

  private add(targetId: string, openerId: string | null): OwnTab {
    const tab = { n: this.nextN++, targetId, openerId };
    this.tabs.push(tab);
    return tab;
  }

  private byId(targetId: string): OwnTab | undefined {
    return this.tabs.find((t) => t.targetId === targetId);
  }

  /** The tab a step runs in (agent-browser's active tab for this session), noted as own. */
  async beforeStep(): Promise<TabWatch | null> {
    const res = await this.port.cli(["tab", "list", "--json"]).catch(() => null);
    if (!res || res.code !== 0) return null;
    let active: { targetId?: unknown; url?: unknown } | undefined;
    try {
      const tabs = JSON.parse(res.stdout)?.data?.tabs as Array<{ active?: boolean; targetId?: unknown; url?: unknown }>;
      active = tabs?.find((t) => t.active);
    } catch {
      return null;
    }
    if (!active || typeof active.targetId !== "string") return null;
    if (!this.byId(active.targetId)) this.add(active.targetId, null);
    this.current = active.targetId;
    return { targetId: active.targetId, url: typeof active.url === "string" ? active.url : "" };
  }

  /** Decides on every tab the watched tab opened and is not yet decided on. */
  async afterStep(watch: TabWatch): Promise<NewTabReport[]> {
    let targets: PageTarget[];
    try {
      targets = await this.port.targets();
    } catch {
      return [];
    }
    const fresh = targets.filter((t) => t.openerId === watch.targetId && !this.byId(t.targetId));
    const reports: NewTabReport[] = [];
    for (const child of fresh) {
      const settled = await this.settleBlank(child, targets);
      if (!settled) continue;
      targets = settled.targets;
      const tab = settled.tab;
      const opener = targets.find((t) => t.targetId === watch.targetId);
      const decided = decideNewTab(
        { openerBefore: watch.url, openerAfter: opener?.url ?? watch.url, url: tab.url },
        this.port.refuse,
      );
      const openerTab = this.byId(watch.targetId);
      const openerView: TabView = { n: openerTab?.n ?? 0, url: opener?.url ?? watch.url, title: opener?.title ?? "" };
      if (decided.decision === "closed") {
        await this.moveTo(watch.targetId);
        await this.port.cli(["tab", "close", child.targetId]).catch(() => undefined);
        this.port.log(`closed a new tab (${decided.reason}${decided.detail ? `: ${decided.detail}` : ""}): ${tab.url}`);
        reports.push({ ...decided, tab: { n: 0, url: tab.url, title: tab.title }, opener: openerView });
      } else {
        const own = this.add(child.targetId, watch.targetId);
        await this.moveTo(child.targetId);
        await this.trim();
        reports.push({ ...decided, tab: { n: own.n, url: tab.url, title: tab.title }, opener: openerView });
      }
    }
    return reports;
  }

  /** The tab once it has left about:blank (or the wait is over); null when it closed meanwhile. */
  private async settleBlank(child: PageTarget, targets: PageTarget[]): Promise<{ tab: PageTarget; targets: PageTarget[] } | null> {
    let tab = child;
    const limit = this.port.blankWaitMs ?? 1500;
    for (let waited = 0; isBlank(tab.url) && waited < limit; waited += BLANK_POLL_MS) {
      await this.sleep(BLANK_POLL_MS);
      try {
        targets = await this.port.targets();
      } catch {
        break;
      }
      const now = targets.find((t) => t.targetId === child.targetId);
      if (!now) return null;
      tab = now;
    }
    return { tab, targets };
  }

  /** Binds the session to `targetId`; when that is a move, tells the engine. */
  private async moveTo(targetId: string): Promise<void> {
    // Sent even when already there: an unpinned session follows a new tab by itself.
    await this.port.cli(["tab", targetId]).catch(() => undefined);
    if (this.current === targetId) return;
    this.current = targetId;
    await this.port.moved(targetId);
  }

  /** Keeps at most MAX_OWN_TABS: closes the oldest opened tab the session is not in. */
  private async trim(): Promise<void> {
    while (this.tabs.length > MAX_OWN_TABS) {
      const oldest = this.tabs.find((t) => t.openerId !== null && t.targetId !== this.current);
      if (!oldest) return;
      this.tabs = this.tabs.filter((t) => t !== oldest);
      await this.port.cli(["tab", "close", oldest.targetId]).catch(() => undefined);
      this.port.log(`closed own tab ${oldest.n}: more than ${MAX_OWN_TABS} open`);
    }
  }

  /**
   * Where the session goes when the tab it drives is gone: that tab's opener, else the newest
   * own tab still open. Forgets the closed tabs. Null when no own tab is left.
   */
  async returnTarget(): Promise<string | null> {
    if (this.tabs.length === 0) return null;
    let open: Set<string>;
    try {
      open = new Set((await this.port.targets()).map((t) => t.targetId));
    } catch {
      return null;
    }
    const gone = this.current ? this.byId(this.current) : undefined;
    this.tabs = this.tabs.filter((t) => open.has(t.targetId));
    if (this.current && open.has(this.current)) return null;
    let next = gone?.openerId ? this.byId(gone.openerId) : undefined;
    next ??= this.tabs[this.tabs.length - 1];
    return next ? next.targetId : null;
  }

  /** The session moved to `targetId` by itself (healing): note it. */
  movedTo(targetId: string): void {
    this.current = targetId;
  }

  /** Before a command when the session has several tabs: back to an own tab if its tab closed. */
  async ensureCurrent(): Promise<void> {
    if (this.tabs.length < 2) return;
    const next = await this.returnTarget();
    if (!next) return;
    this.port.log("its tab closed; back to the tab it came from");
    await this.moveTo(next);
  }

  /** The session's tabs still open, oldest first. */
  async list(): Promise<OwnTabView[]> {
    const targets = await this.port.targets().catch(() => [] as PageTarget[]);
    const views: OwnTabView[] = [];
    for (const tab of this.tabs) {
      const t = targets.find((x) => x.targetId === tab.targetId);
      if (!t) continue;
      const opener = tab.openerId ? this.byId(tab.openerId) : undefined;
      views.push({
        n: tab.n,
        url: t.url,
        title: t.title,
        current: tab.targetId === this.current,
        ...(opener ? { opener: opener.n } : {}),
      });
    }
    return views;
  }

  /** Runs a `tab` step. */
  async runStep(step: Extract<Step, { action: "tab" }>): Promise<StepOutcome> {
    const start = Date.now();
    const fail = (error: string): StepOutcome => ({ step, ok: false, status: "failed", error, ms: Date.now() - start });
    const views = await this.list();
    const here = views.find((v) => v.current);
    const dest = step.op === "switch" ? views.find((v) => v.n === step.tab) : views.find((v) => v.n === here?.opener);
    if (!dest) {
      return fail(
        step.op === "switch"
          ? `no open tab ${step.tab ?? "(none given)"}; open tabs: ${views.map((v) => v.n).join(", ") || "none"}`
          : "this tab was not opened from another tab of this task",
      );
    }
    const destTab = this.tabs.find((t) => t.n === dest.n)!;
    const hereTab = here ? this.tabs.find((t) => t.n === here.n) : undefined;
    await this.moveTo(destTab.targetId);
    if (step.op === "close" && hereTab) {
      await this.port.cli(["tab", "close", hereTab.targetId]).catch(() => undefined);
      this.tabs = this.tabs.filter((t) => t !== hereTab);
    }
    return { step, ok: true, status: "ok", ms: Date.now() - start, detail: `now in tab ${dest.n}: ${dest.url}` };
  }

  /**
   * Task end and engine stop: back to the tab the session started in, close every tab it opened.
   * Only tabs the browser reported as opened from one of its tabs are closed by id; the tab it
   * started in is left to the engine (agent-browser closes the bound tab on stop).
   */
  async release(): Promise<void> {
    if (this.tabs.length < 2) return;
    const open = new Set((await this.port.targets().catch(() => [] as PageTarget[])).map((t) => t.targetId));
    const alive = this.tabs.filter((t) => open.has(t.targetId));
    const home = alive.find((t) => t.openerId === null) ?? alive.find((t) => t.targetId === this.current);
    if (!home) return this.reset();
    if (this.current !== home.targetId) await this.moveTo(home.targetId);
    for (const tab of alive) {
      if (tab !== home && tab.openerId !== null) await this.port.cli(["tab", "close", tab.targetId]).catch(() => undefined);
    }
    this.tabs = [{ ...home, openerId: null }];
  }
}
