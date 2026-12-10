/** Download what a table shows, as CSV or NDJSON. Nested values are written as JSON. */
export type ExportFormat = "csv" | "ndjson";

function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: ReadonlyArray<Record<string, unknown>>): string {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

export function download(name: string, format: ExportFormat, rows: ReadonlyArray<Record<string, unknown>>): void {
  const body = format === "csv" ? toCsv(rows) : rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const blob = new Blob([body], { type: format === "csv" ? "text/csv" : "application/x-ndjson" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `catscan-${name}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}.${format === "csv" ? "csv" : "ndjson"}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
