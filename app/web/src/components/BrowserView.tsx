/**
 * The agent's browser, live: a picture fetched from /api/browser/frame every 0.5, 1 or 2 s, at
 * once after a step or a wait, and on Refresh. The next picture is decoded before it replaces the
 * last, so the view never flashes.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { panel } from "../api/panel";
import { ms } from "../lib/format";

const CADENCES = [
  { ms: 500, label: "0.5 s" },
  { ms: 1000, label: "1 s" },
  { ms: 2000, label: "2 s" },
];

interface Shown {
  src: string;
  url: string;
  viewport: string | null;
  capturedAt: number;
}

export function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

export function BrowserView({
  nudge,
  lastStep,
  busy,
  expanded,
  onExpand,
  say,
}: {
  /** Changes when a task event makes a new picture worth fetching at once. */
  nudge: number;
  lastStep: { text: string; ms: number } | null;
  /** A task is on screen, so an empty picture means it has not opened a page yet. */
  busy: boolean;
  expanded: boolean;
  onExpand: () => void;
  say: (line: string) => void;
}) {
  const [paused, setPaused] = useState(false);
  const [cadence, setCadence] = useState(1000);
  const [shown, setShown] = useState<Shown | null>(null);
  const inFlight = useRef(false);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const now = useNow(250);

  const refresh = useCallback(async (force: boolean) => {
    if ((pausedRef.current && !force) || inFlight.current) return;
    inFlight.current = true;
    try {
      const frame = await panel.frame();
      if (!frame) return;
      const src = URL.createObjectURL(frame.blob);
      const ok = await new Promise<boolean>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(true);
        img.onerror = () => resolve(false);
        img.src = src;
      });
      if (!ok) {
        URL.revokeObjectURL(src);
        return;
      }
      setShown((prev) => {
        if (prev) URL.revokeObjectURL(prev.src);
        return { src, url: frame.url || prev?.url || "", viewport: frame.viewport ?? prev?.viewport ?? null, capturedAt: frame.capturedAt };
      });
    } catch {
      // A missed picture is replaced by the next one.
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    if (paused) return;
    const id = setInterval(() => void refresh(false), cadence);
    return () => clearInterval(id);
  }, [paused, cadence, refresh]);

  useEffect(() => {
    void refresh(true);
  }, [nudge, refresh]);

  const togglePause = () => {
    setPaused((p) => !p);
    if (paused) void refresh(true);
  };

  const copy = async () => {
    if (!shown?.url) return;
    try {
      await navigator.clipboard.writeText(shown.url);
      say("Copied the page address.");
    } catch {
      say("Could not copy the address.");
    }
  };

  const stream = paused ? "paused" : shown ? "live" : "idle";
  const openable = shown?.url && /^https?:\/\//i.test(shown.url) ? shown.url : null;

  return (
    <section className="sheet browser" aria-label="The agent's browser">
      <div className="browser-bar">
        <span className="live-dot" data-on={stream === "live"} data-stream={stream}>
          {stream === "paused" ? "Paused" : stream === "live" ? "Live" : "Idle"}
        </span>
        <span className="browser-url mono" title={shown?.url ?? ""}>
          {shown?.url || "No page open yet"}
        </span>
        <button className="btn small" onClick={copy} disabled={!shown?.url} title="Copy the page address">
          Copy
        </button>
        <span className="tag mono" title="Viewport">
          {shown?.viewport ?? "1280×720"}
        </span>
        <select className="select small" aria-label="Refresh interval" title="How often the picture refreshes" value={cadence} onChange={(e) => setCadence(Number(e.target.value))}>
          {CADENCES.map((c) => (
            <option key={c.ms} value={c.ms}>
              {c.label}
            </option>
          ))}
        </select>
        <button className="btn small" onClick={togglePause}>
          {paused ? "Resume" : "Pause"}
        </button>
        <button className="btn small" onClick={() => void refresh(true)}>
          Refresh
        </button>
        <button className="btn small" onClick={onExpand} aria-pressed={expanded}>
          {expanded ? "Split evenly" : "Expand"}
        </button>
      </div>
      <div className="browser-stage">
        {shown ? (
          <img src={shown.src} alt="The agent's browser, live" />
        ) : (
          <div className="state">
            <h3>No page open yet</h3>
            <p>The agent's browser shows up here as soon as it opens a page.</p>
          </div>
        )}
      </div>
      <div className="browser-hud">
        <span className="hud-step">{lastStep ? `Last step: ${lastStep.text} (${ms(lastStep.ms)})` : busy ? "Waiting for the next browser step" : "No browser activity yet"}</span>
        <span className="muted nowrap">{shown ? `Updated ${Math.max(0, (now - shown.capturedAt) / 1000).toFixed(1)} s ago` : "No picture yet"}</span>
        {openable ? (
          <a href={openable} target="_blank" rel="noopener noreferrer">
            Open page
          </a>
        ) : null}
      </div>
    </section>
  );
}
