/**
 * Sets up the owner account: username, phone, password and authenticator. Asks only for what is
 * missing, so running it again on a set-up owner changes nothing.
 *
 *   npm run user:bootstrap
 */
import { Pool } from "pg";
import QRCode from "qrcode";
import {
  buildOtpAuthUrl,
  decryptSecret,
  encryptSecret,
  generateTotpSecretBase32,
  hashPasscode,
  verifyTotpCode,
} from "../src/auth/crypto";
import { AccountInputError, parseNewPassword, parsePhone, parseUsername } from "../src/model/accounts";
import { runMigrations } from "../src/model/store/migrator";
import { AccountsStore } from "../src/model/store/pgAccounts";
import { createPrompter, loadAppEnv } from "./lib/cli";

type Prompter = ReturnType<typeof createPrompter>;

async function askUntilValid<T>(prompt: () => Promise<string>, parse: (raw: string) => T): Promise<T> {
  for (;;) {
    try {
      return parse(await prompt());
    } catch (err) {
      if (!(err instanceof AccountInputError)) throw err;
      console.log(err.message);
    }
  }
}

async function askNewPassword(io: Prompter, username: string): Promise<string> {
  for (;;) {
    const password = await askUntilValid(() => io.askSecret("Password (at least 12 characters): "), (raw) => parseNewPassword(raw, username));
    if ((await io.askSecret("Same password again: ")) === password) return password;
    console.log("The two did not match.");
  }
}

async function confirmCode(io: Prompter, secret: string): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const code = await io.ask(`Code from your authenticator app (try ${attempt} of 3): `);
    if (verifyTotpCode(secret, code)) return true;
    console.log(verifyTotpCode(secret, code, Date.now(), 20) ? "That code is from another time window. Check your phone's clock." : "That code did not match.");
  }
  return false;
}

async function main(): Promise<void> {
  const { databaseUrl, encryptionKey } = loadAppEnv();
  const pool = new Pool({ connectionString: databaseUrl });
  const io = createPrompter();
  try {
    await runMigrations(pool);
    const store = new AccountsStore(pool);
    const owner = (await store.owner())!;
    const { user } = owner;

    if (user.status === "active" && owner.totpSecretEnc) {
      console.log(`The owner is set up already: ${user.username}, ${user.phone}. Nothing to do.`);
      return;
    }
    if (user.status === "disabled") throw new Error("The owner account is disabled; re-enable it in the database first.");

    const placeholder = user.status === "invited";
    const username = placeholder
      ? await askUntilValid(async () => (await io.ask(`Username [${user.username}]: `)) || user.username, parseUsername)
      : user.username;
    const phone = user.phone ?? (await askUntilValid(() => io.ask("Phone number (international, such as +14155550123): "), parsePhone));
    const passwordHash = owner.passwordHash ? undefined : await hashPasscode(await askNewPassword(io, username));

    let totpSecretEnc: string | undefined;
    if (owner.totpSecretEnc) {
      console.log("Your authenticator from approvals carries over. Sign-ins will ask for its code too.");
      if (!(await confirmCode(io, decryptSecret(owner.totpSecretEnc, encryptionKey)))) {
        throw new Error("The authenticator code did not match, so nothing was saved. Run `npm run setup-auth -- --verify-only` to check it.");
      }
    } else {
      const secret = generateTotpSecretBase32();
      const url = buildOtpAuthUrl(secret, username);
      console.log("Scan this with an authenticator app. Sign-ins and money approvals ask for its code.");
      console.log(await QRCode.toString(url, { type: "terminal", small: true }));
      console.log(`Or enter the key by hand: ${secret}`);
      if (!(await confirmCode(io, secret))) throw new Error("The authenticator code did not match, so nothing was saved.");
      totpSecretEnc = encryptSecret(secret, encryptionKey);
    }

    const saved = await store.updateOwner({ username, phone, passwordHash, totpSecretEnc });
    await store.audit({ action: "owner.bootstrap", outcome: "ok", userId: saved.id, detail: { username } }, new Date());
    console.log(`The owner ${saved.username} can sign in at /login on the panel.`);
  } finally {
    io.close();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
