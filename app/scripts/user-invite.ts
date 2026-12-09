/**
 * Creates a single-use invite on behalf of the owner and prints its link (valid 7 days).
 *
 *   npm run user:invite -- --role member --phone +14155550123
 *
 * The link starts with PANEL_PUBLIC_URL, or http://localhost:<PANEL_PORT> when that is unset.
 */
import { Pool } from "pg";
import { Accounts } from "../src/accounts/service";
import { AccountInputError } from "../src/model/accounts";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { flag, loadAppEnv } from "./lib/cli";

async function main(): Promise<void> {
  const { databaseUrl, encryptionKey } = loadAppEnv();
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const store = new AccountsStore(pool);
    const owner = await store.owner();
    if (owner?.user.status !== "active") throw new Error("Set up the owner first: npm run user:bootstrap");
    const accounts = new Accounts({ store, encryptionKey });
    const { token, invite } = await accounts.createInvite(
      owner.user,
      { role: flag("role") ?? "member", phone: flag("phone") },
      { ip: null, userAgent: "user:invite" },
    );
    const base = (process.env.PANEL_PUBLIC_URL?.trim() || `http://localhost:${process.env.PANEL_PORT?.trim() || "4200"}`).replace(/\/+$/, "");
    console.log(`Invite for ${invite.role === "admin" ? "an admin" : "a member"} at ${invite.phone}, valid until ${invite.expiresAt.toISOString()}:`);
    console.log(`${base}/invite/${token}`);
  } finally {
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof AccountInputError ? `--${err.field}: ${err.message}` : err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
