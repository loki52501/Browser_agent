/**
 * Why a URL points at this machine or a private network, or null when its host is public.
 * The browser agent must never open these: the app's panel and settings API, Chrome's CDP
 * port and cloud metadata all live there.
 */
export function internalHostReason(url: string | URL): string | null {
  let u: URL;
  try {
    u = typeof url === "string" ? new URL(url.trim()) : url;
  } catch {
    return "not a valid URL";
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "localhost.localdomain") return "localhost is not reachable";
  if (host.endsWith(".local") || host.endsWith(".internal")) return "a local network name is not reachable";
  const ip = privateIpReason(host);
  if (ip) return ip;
  if (!host.includes(".") && !host.startsWith("[")) return "not a public host name";
  return null;
}

function privateIpReason(host: string): string | null {
  if (host.startsWith("[")) {
    // IPv6: only global unicast (2000::/3) is public; loopback, link-local, unique-local,
    // IPv4-mapped and the rest are refused.
    const first = Number.parseInt(host.slice(1).split(":")[0] || "0", 16);
    return first >= 0x2000 && first <= 0x3fff ? null : "a private, loopback or link-local address is not reachable";
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  const isPrivate =
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
  return isPrivate ? "a private, loopback or link-local address is not reachable" : null;
}
