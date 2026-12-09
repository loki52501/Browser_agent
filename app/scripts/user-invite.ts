/**
 * Creates a single-use invite on behalf of the owner and prints its link (valid 7 days).
 *
 *   npm run user:invite -- --role member --phone +14155550123
 *
 * The link starts with the public base URL the app's other links use: PORTAL_BASE_URL, else
 * app/.tunnel-url, else http://127.0.0.1:<PANEL_PORT>.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { InviteLinks } from "../src/accounts/invites";
import { Accounts } from "../src/accounts/service";
import { AccountInputError } from "../src/model/accounts";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { publicBaseUrl } from "../src/publicBaseUrl";
import { flag, loadAppEnv } from "./lib/cli";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<void> {
  const { databaseUrl, encryptionKey } = loadAppEnv();
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const store = new AccountsStore(pool);
    const owner = await store.owner();
    if (owner?.user.status !== "active") throw new Error("Set up the owner first: npm run user:bootstrap");
    const accounts = new Accounts({ store, encryptionKey });
    const base = publicBaseUrl({ portalBaseUrl: process.env.PORTAL_BASE_URL?.trim() || undefined, panelPort: Number(process.env.PANEL_PORT?.trim() || 4200) }, APP_ROOT);
    const invites = new InviteLinks({ accounts, userOf: async (id) => (await store.credentials(id))?.user ?? null, publicBaseUrl: () => base });
    const { url, invite } = await invites.create(owner.user, { role: flag("role") ?? "member", phone: flag("phone") }, "cli", { ip: null, userAgent: "user:invite" });
    console.log(`Invite for ${invite.role === "admin" ? "an admin" : "a member"} at ${invite.phone}, valid until ${invite.expiresAt.toISOString()}:`);
    console.log(url);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof AccountInputError ? `--${err.field}: ${err.message}` : err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
