import fs from "node:fs";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { decryptSecret, verifyTotpCode } from "../src/auth/crypto";
import { AuthServiceImpl } from "../src/auth/service";
import { runMigrations } from "../src/model/store/migrator";
import { createPgStores, ownerUserId } from "../src/model/store/pgStore";
import type { Store } from "../src/model/store/Store";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r")
      : inner;
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = normalized.slice(0, eqIdx).trim();
    const val = parseEnvValue(normalized.slice(eqIdx + 1));
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function promptMaskedTty(promptText: string): Promise<string> {
  process.stdout.write(promptText);

  return new Promise<string>((resolve, reject) => {
    let buffer = "";
    const stdin = process.stdin;
    const prevRawMode = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(Boolean(prevRawMode));
      stdin.pause();
    };

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new Error("Setup cancelled by user"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(buffer);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          buffer += ch;
          process.stdout.write("*");
        }
      }
    };

    stdin.on("data", onData);
  });
}

async function verifyStoredTotpInteractive(
  auth: AuthServiceImpl,
  store: Store,
  encryptionKey: string,
  rl: Interface
): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const code = (
      await rl.question(
        `Enter the 6-digit code from your authenticator app (attempt ${attempt}/3): `
      )
    ).trim();

    if (await auth.verifyTotp(code)) {
      return true;
    }

    const normalized = code.replace(/[\s-]+/g, "");
    if (!/^\d{6}$/.test(normalized)) {
      console.log("Expected 6 digits (e.g. 123456 or 123 456).");
      continue;
    }

    const secrets = await store.authSecrets.get();
    let driftMatched = false;
    if (secrets?.totpEncryptedSecret) {
      const secretBase32 = decryptSecret(
        secrets.totpEncryptedSecret,
        encryptionKey
      );
      driftMatched = verifyTotpCode(secretBase32, code, Date.now(), 20);
    }

    if (driftMatched) {
      console.log(
        "Your code matches a different time window — your phone's clock appears out of sync with this PC. Enable \"Set time automatically\" on your phone and try again."
      );
    } else {
      console.log(
        "Invalid TOTP code. Make sure you scanned the latest QR code (or entered the exact 32-character secret as Time-based / TOTP, 6 digits, 30s)."
      );
    }
  }

  return false;
}

async function main(): Promise<void> {
  loadDotEnvIfPresent(path.resolve(process.cwd(), ".env"));
  loadDotEnvIfPresent(path.resolve(APP_ROOT, ".env"));

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("Error: DATABASE_URL environment variable is required.");
    process.exitCode = 1;
    return;
  }

  const encryptionKey = process.env.AUTH_ENCRYPTION_KEY?.trim();
  if (!encryptionKey) {
    console.error(
      "Error: AUTH_ENCRYPTION_KEY environment variable is required (e.g. 64 hex chars)."
    );
    process.exitCode = 1;
    return;
  }

  const verifyOnly = process.argv.includes("--verify-only");
  const isTtyRawSupported =
    process.stdin.isTTY && typeof process.stdin.setRawMode === "function";

  const stores = createPgStores({ connectionString: databaseUrl, appRole: false });
  // On a new server the database is empty: create the tables first, as the app does on start.
  const applied = await runMigrations(stores.allPool);
  if (applied.length > 0) console.log(`Created database tables (${applied.length} migration(s)).`);
  // The approval passcode and TOTP set up here are the owner's.
  const store = stores.forUser(await ownerUserId(stores.allPool));
  const auth = new AuthServiceImpl({
    store,
    encryptionKey,
    ownerEmail: process.env.OWNER_EMAIL?.trim() || undefined,
  });

  let rl: Interface | undefined;
  const ensureReadline = (): Interface => {
    if (!rl) {
      rl = createInterface({ input: process.stdin, output: process.stdout });
    }
    return rl;
  };

  try {
    if (verifyOnly) {
      console.log("Agent Browser TOTP Verification");
      console.log("-------------------------------");
      const existing = await store.authSecrets.get();
      if (!existing?.totpEncryptedSecret) {
        console.error(
          "No TOTP secret is configured yet. Run `npm run setup-auth` first."
        );
        process.exitCode = 1;
        return;
      }

      const verified = await verifyStoredTotpInteractive(
        auth,
        store,
        encryptionKey,
        ensureReadline()
      );
      if (!verified) {
        console.error(
          "Failed to verify TOTP code. Please re-run `npm run setup-auth`."
        );
        process.exitCode = 1;
        return;
      }

      console.log("TOTP verified.");
      return;
    }

    console.log("Agent Browser Auth Setup");
    console.log("------------------------");

    const promptPasscode = async (promptText: string): Promise<string> => {
      if (isTtyRawSupported) {
        return promptMaskedTty(promptText);
      }
      return ensureReadline().question(promptText);
    };

    let passcode = "";
    while (true) {
      const first = await promptPasscode(
        "Enter owner passcode (minimum 4 characters): "
      );
      if (first.length < 4) {
        console.log("Passcode must be at least 4 characters.");
        continue;
      }
      const confirm = await promptPasscode("Confirm owner passcode: ");
      if (first !== confirm) {
        console.log("Passcodes did not match. Please try again.");
        continue;
      }
      passcode = first;
      break;
    }

    await auth.setPasscode(passcode);
    console.log("Owner passcode saved (Argon2id hash).");

    // Create readline only after raw-mode stdin completes so keypress handlers never collide.
    const activeRl = ensureReadline();

    const defaultLabel = process.env.OWNER_EMAIL?.trim() || "owner";
    const labelAnswer = (
      await activeRl.question(`Authenticator account label [${defaultLabel}]: `)
    ).trim();
    const accountLabel = labelAnswer || defaultLabel;

    const issuerAnswer = (
      await activeRl.question("Authenticator issuer [AgentBrowser]: ")
    ).trim();
    const issuer = issuerAnswer || "AgentBrowser";

    const totp = await auth.setupTotp(accountLabel, issuer);
    const qr = await QRCode.toString(totp.otpauthUrl, {
      type: "terminal",
      small: true,
    });
    const groupedSecret = totp.secretBase32.replace(/(.{4})/g, "$1 ").trim();

    console.log("\nTOTP secret provisioned and encrypted in Postgres.");
    console.log("Scan this QR code with your authenticator app:\n");
    console.log(qr);
    console.log(`otpauth URI: ${totp.otpauthUrl}`);
    console.log(`Manual entry secret: ${groupedSecret}`);
    console.log(
      "Type: Time-based (TOTP), 6 digits, 30s — enter ONLY the secret key (not the otpauth:// URL).\n"
    );

    const verified = await verifyStoredTotpInteractive(
      auth,
      store,
      encryptionKey,
      activeRl
    );
    if (!verified) {
      console.error("Failed to verify TOTP code. Please re-run setup-auth.");
      process.exitCode = 1;
      return;
    }

    console.log("Auth setup verified and complete.");
  } finally {
    rl?.close();
    await stores.close();
  }
}

main().catch((err: unknown) => {
  console.error(
    "setup-auth failed:",
    err instanceof Error ? err.message : String(err)
  );
  process.exitCode = 1;
});
