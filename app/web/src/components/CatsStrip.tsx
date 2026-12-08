/**
 * The CATS strip: Channel, AI, Tools and Store as four segments sized by their share of the time,
 * with waiting for the owner and runner glue as their own segments so the four add up honestly.
 */
import type { LayerTimes, SpanLayer } from "../api/types";
import { ALL_LAYERS, LAYERS } from "../lib/domain";
import { ms, pct } from "../lib/format";
import { Link } from "../lib/router";

interface Props {
  layerMs: LayerTimes;
  variant?: "hero" | "compact";
  /** Where a segment opens (the traces that spent the most time there). */
  hrefFor?: (layer: SpanLayer) => string;
  legend?: boolean;
}

export function CatsStrip({ layerMs, variant = "hero", hrefFor, legend = true }: Props) {
  const total = ALL_LAYERS.reduce((a, l) => a + Math.max(0, layerMs[l]), 0) || 1;
  const share = (l: SpanLayer) => Math.max(0, layerMs[l]) / total;
  return (
    <div>
      <div className={`cats-strip ${variant}`} role="img" aria-label={ALL_LAYERS.map((l) => `${LAYERS[l].label} ${pct(share(l))}`).join(", ")}>
        {ALL_LAYERS.map((l) => {
          const s = share(l);
          if (s <= 0) return null;
          const m = LAYERS[l];
          const wide = s > 0.085;
          const body =
            variant === "hero" && wide ? (
              <>
                {m.letter ? <span className="l-letter" aria-hidden="true">{m.letter}</span> : null}
                <span className="l-pct">{pct(s)}</span>
                <span className="l-name">{m.label}</span>
              </>
            ) : null;
          const style = { flexGrow: s, flexBasis: 0, background: m.color };
          const title = `${m.label}: ${pct(s, 1)} (${ms(layerMs[l])})`;
          const cls = `seg-l ${l === "owner" || l === "runner" ? l : ""}`;
          return hrefFor ? (
            <Link key={l} to={hrefFor(l)} className={cls} style={style} title={`${title}. Open the traces`}>
              {body}
            </Link>
          ) : (
            <div key={l} className={cls} style={style} title={title}>
              {body}
            </div>
          );
        })}
      </div>
      {legend ? (
        <div className="cats-legend">
          {ALL_LAYERS.map((l) => (
            <span key={l}>
              <i style={l === "owner" ? { background: "var(--owner-hatch)", boxShadow: "inset 0 0 0 1px var(--saffron)" } : { background: LAYERS[l].color }} />
              {LAYERS[l].label} <b>{pct(share(l))}</b>
              <span className="muted mono">{ms(layerMs[l])}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
