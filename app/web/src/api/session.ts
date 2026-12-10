/**
 * The panel answers 401 when the session ended (`login_required`) or a settings change needs the
 * password again (`reauth_required`). Either way the browser goes to that page and comes back here.
 */
export function leaveIfSignedOut(res: Response, body: unknown): void {
  if (res.status !== 401) return;
  const back = encodeURIComponent(location.pathname + location.search);
  const reauth = (body as { error?: string } | null)?.error === "reauth_required";
  location.assign(`${reauth ? "/account/reauth" : "/login"}?next=${back}`);
}
