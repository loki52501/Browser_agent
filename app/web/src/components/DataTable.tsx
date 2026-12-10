import { useMemo, useState, type ReactNode } from "react";
import { navigate } from "../lib/router";
import { Empty, ExportMenu } from "./ui";

export interface Column<T> {
  key: string;
  label: string;
  render: (row: T) => ReactNode;
  /** Sort value; a column without one cannot be sorted. */
  sort?: (row: T) => number | string;
  num?: boolean;
  className?: string;
  title?: string;
}

export interface SortState {
  key: string;
  order: "asc" | "desc";
}

interface Props<T> {
  rows: T[];
  columns: Array<Column<T>>;
  rowKey: (row: T) => string;
  /** Where a row opens. Rows with an address are links for the keyboard too. */
  rowHref?: (row: T) => string | null;
  onRowClick?: (row: T) => void;
  selectedKey?: string | null;
  /** Export name; the export writes `exportRow` of every row (default: the row itself). */
  exportName?: string;
  exportRow?: (row: T) => Record<string, unknown>;
  /** Sorting done by the server: the table shows it and reports clicks. */
  sort?: SortState;
  onSort?: (key: string) => void;
  defaultSort?: SortState;
  empty?: ReactNode;
  foot?: ReactNode;
  label: string;
}

export function DataTable<T>(p: Props<T>) {
  const [local, setLocal] = useState<SortState | undefined>(p.defaultSort);
  const sort = p.sort ?? local;
  const rows = useMemo(() => {
    if (p.onSort || !sort) return p.rows;
    const col = p.columns.find((c) => c.key === sort.key);
    if (!col?.sort) return p.rows;
    const f = col.sort;
    const dir = sort.order === "asc" ? 1 : -1;
    return [...p.rows].sort((a, b) => {
      const x = f(a);
      const y = f(b);
      return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
    });
  }, [p.rows, p.columns, p.onSort, sort]);

  const clickSort = (key: string) => {
    if (p.onSort) return p.onSort(key);
    setLocal((s) => (s?.key === key ? { key, order: s.order === "asc" ? "desc" : "asc" } : { key, order: "desc" }));
  };

  const open = (row: T) => {
    if (p.onRowClick) return p.onRowClick(row);
    const to = p.rowHref?.(row);
    if (to) navigate(to);
  };
  const clickable = Boolean(p.onRowClick || p.rowHref);

  return (
    <>
      <div className="table-wrap">
        <table className="data" aria-label={p.label}>
          <thead>
            <tr>
              {p.columns.map((c) => (
                <th key={c.key} className={c.num ? "num" : undefined} aria-sort={sort?.key === c.key ? (sort.order === "asc" ? "ascending" : "descending") : undefined} title={c.title}>
                  {c.sort ? (
                    <button onClick={() => clickSort(c.key)}>
                      {c.label}
                      <span aria-hidden="true">{sort?.key === c.key ? (sort.order === "asc" ? "↑" : "↓") : ""}</span>
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const key = p.rowKey(row);
              return (
                <tr
                  key={key}
                  className={clickable ? "clickable" : undefined}
                  aria-selected={p.selectedKey === key ? true : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={clickable ? (e) => {
                    if ((e.target as HTMLElement).closest("a,button")) return;
                    open(row);
                  } : undefined}
                  onKeyDown={clickable ? (e) => {
                    if (e.key === "Enter") open(row);
                  } : undefined}
                >
                  {p.columns.map((c) => (
                    <td key={c.key} className={[c.num ? "num" : "", c.className ?? ""].join(" ").trim() || undefined}>
                      {c.render(row)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length === 0 ? p.empty ?? <Empty title="Nothing in this range">Pick a longer time range or clear a filter.</Empty> : null}
      {p.exportName || p.foot ? (
        <div className="table-foot">
          {p.foot ?? <span>{rows.length.toLocaleString("en-US")} rows</span>}
          {p.exportName ? <ExportMenu name={p.exportName} rows={() => rows.map((r) => (p.exportRow ? p.exportRow(r) : (r as Record<string, unknown>)))} /> : null}
        </div>
      ) : null}
    </>
  );
}
