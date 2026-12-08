import type { SpanTokens } from "../model/telemetry";
import { ANTHROPIC_PRICES, type PriceEntry } from "./prices";

const DATED = /^(.*)-\d{8}$/;

/** The price entry for a model id: exact, or a dated snapshot of a priced id. */
export function priceFor(model: string, table: Readonly<Record<string, PriceEntry>> = ANTHROPIC_PRICES): PriceEntry | null {
  const exact = table[model];
  if (exact) return exact;
  const dated = DATED.exec(model);
  return dated ? (table[dated[1]] ?? null) : null;
}

/** USD for one call; null when the model has no price (shown without cost, listed as missing). */
export function costUsd(
  model: string,
  tokens: SpanTokens,
  table: Readonly<Record<string, PriceEntry>> = ANTHROPIC_PRICES,
): number | null {
  const entry = priceFor(model, table);
  if (!entry) return null;
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const pr = entry.longPrompt && prompt > entry.longPrompt.overTokens ? entry.longPrompt.pricing : entry.pricing;
  if (pr.inputPerMTok === null || pr.outputPerMTok === null) return null;
  return (
    (tokens.input * pr.inputPerMTok +
      tokens.output * pr.outputPerMTok +
      tokens.cacheRead * (pr.cacheReadPerMTok ?? pr.inputPerMTok) +
      tokens.cacheWrite * (pr.cacheWritePerMTok ?? pr.inputPerMTok)) /
    1_000_000
  );
}
