/**
 * A small router on the History API. The address holds the screen and every filter, so any view
 * can be bookmarked and the back button undoes a filter.
 */
import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from "react";

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
window.addEventListener("popstate", notify);

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (to === location.pathname + location.search) return;
  history[opts.replace ? "replaceState" : "pushState"](null, "", to);
  notify();
  if (!opts.replace) window.scrollTo(0, 0);
}

export interface Loc {
  path: string;
  params: URLSearchParams;
}

export function useLocation(): Loc {
  const href = useSyncExternalStore(subscribe, () => location.pathname + location.search);
  const u = new URL(href, location.origin);
  return { path: u.pathname.replace(/\/+$/, "") || "/", params: u.searchParams };
}

/** Params carried from screen to screen: the time range and the mock switch. */
const STICKY = ["range", "mock"];

/** Builds an address, keeping the sticky params of the current one. Empty values are dropped. */
export function href(path: string, params: Record<string, string | number | null | undefined> = {}): string {
  const cur = new URLSearchParams(location.search);
  const next = new URLSearchParams();
  for (const k of STICKY) {
    const v = cur.get(k);
    if (v) next.set(k, v);
  }
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "") next.delete(k);
    else next.set(k, String(v));
  }
  const q = next.toString();
  return q ? `${path}?${q}` : path;
}

/** Changes some params of the current address in place (filters, sort, tabs). */
export function setParams(patch: Record<string, string | number | null | undefined>, opts: { replace?: boolean } = { replace: true }): void {
  const next = new URLSearchParams(location.search);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === "") next.delete(k);
    else next.set(k, String(v));
  }
  const q = next.toString();
  navigate(q ? `${location.pathname}?${q}` : location.pathname, opts);
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { to: string; children: ReactNode };

export function Link({ to, onClick, ...rest }: LinkProps) {
  const handle = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} onClick={handle} {...rest} />;
}
