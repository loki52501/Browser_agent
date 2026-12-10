/**
 * Checks a user's phone with a real Vapi call that reads a 6-digit code; you type the code here.
 * Same rules and audit rows as the account page's "Call me with a code" (3 calls an hour per user
 * and per number, 5 tries, 10 minutes). It places a real call, so run it with the phone at hand.
 * It does not migrate: start the app once on this code first, so migration 011 is applied.
 *
 *   npm run phone:verify -- --user loki
 */
import { Pool } from "pg";
import { ChannelAccounts } from "../src/accounts/channels";
import { Accounts } from "../src/accounts/service";
import { createVapiCodeCaller, vapiCanCall } from "../src/channels/vapi";
import { normalizeUsername } from "../src/model/accounts";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { createPrompter, flag, loadAppEnv } from "./lib/cli";

async function main(): Promise<void> {
  const { databaseUrl, encryptionKey } = loadAppEnv();
  const username = flag("user");
  if (!username) throw new Error("Usage: npm run phone:verify -- --user <username>");
  const vapi = {
    vapiApiKey: process.env.VAPI_API_KEY?.trim(),
    vapiAssistantId: process.env.VAPI_ASSISTANT_ID?.trim(),
    vapiPhoneNumberId: process.env.VAPI_PHONE_NUMBER_ID?.trim(),
  };
  if (!vapiCanCall(vapi)) throw new Error("VAPI_API_KEY, VAPI_ASSISTANT_ID and VAPI_PHONE_NUMBER_ID must be set (app/.env).");

  const pool = new Pool({ connectionString: databaseUrl });
  const io = createPrompter();
  try {
    const { rows } = await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_name = 'telegram_link_codes'`);
    if (rows.length === 0) throw new Error("Migration 011 is not applied here. Start the app on this code once first.");
    const store = new AccountsStore(pool);
    const accounts = new Accounts({ store, encryptionKey });
    const channels = new ChannelAccounts({ store, audit: (entry) => accounts.audit(entry), callCode: createVapiCodeCaller(vapi) });
    const user = (await store.findByUsername(normalizeUsername(username)))?.user;
    if (!user || user.status !== "active") throw new Error(`No active user named ${username}.`);
    if (!user.phone) throw new Error(`${user.username} has no phone number.`);
    console.log(`${user.username}: ${user.phone}, ${user.phoneVerifiedAt ? `verified ${user.phoneVerifiedAt.toISOString()}` : "not verified"}.`);

    const meta = { ip: "cli", userAgent: "npm run phone:verify" };
    const started = await channels.startPhoneCheck(user, meta);
    if (started.kind === "throttled") throw new Error(`Throttled: try again in ${Math.ceil(started.retryAfterSeconds / 60)} minutes.`);
    if (started.kind !== "calling") throw new Error(`The call was not placed (${started.kind}). See the phone.verify.call row in audit_log.`);
    console.log(`Calling ${user.phone}. The code works until ${started.expiresAt.toISOString()}.`);

    for (;;) {
      const result = await channels.confirmPhone(user, await io.ask("Code from the call: "), meta);
      if (result === "verified") {
        console.log(`Verified. Calls from ${user.phone} now reach ${user.username}'s agent.`);
        return;
      }
      if (result !== "wrong_code") throw new Error(`Not verified: ${result}.`);
      console.log("That code did not match.");
    }
  } finally {
    io.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
