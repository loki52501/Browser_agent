import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { Algorithm, hash as argon2Hash, verify as argon2Verify } from "@node-rs/argon2";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const ENCRYPTION_VERSION = "v1";
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

/**
 * Hashes a passcode or short-lived verification code using Argon2id.
 */
export async function hashPasscode(passcode: string): Promise<string> {
  if (!passcode) {
    throw new Error("Passcode must not be empty");
  }
  return argon2Hash(passcode, { algorithm: Algorithm.Argon2id });
}

/**
 * Verifies a plaintext passcode against a stored Argon2id PHC hash.
 */
export async function verifyPasscodeHash(
  storedHash: string,
  passcode: string
): Promise<boolean> {
  if (!storedHash || !passcode) {
    return false;
  }
  try {
    return await argon2Verify(storedHash, passcode);
  } catch {
    return false;
  }
}

/**
 * Derives a 32-byte AES-256 key from a hex, base64, or passphrase string.
 */
function deriveEncryptionKey(encryptionKey: string): Buffer {
  const trimmed = encryptionKey.trim();
  if (!trimmed) {
    throw new Error("Encryption key must not be empty");
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.length === 32) {
      return decoded;
    }
  }
  return createHash("sha256").update(trimmed, "utf8").digest();
}

/**
 * Encrypts a UTF-8 secret with AES-256-GCM using a fresh 12-byte random IV.
 */
export function encryptSecret(plaintext: string, encryptionKey: string): string {
  const key = deriveEncryptionKey(encryptionKey);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    ENCRYPTION_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

/**
 * Decrypts a payload produced by {@link encryptSecret}, throwing on wrong key or tampering.
 */
export function decryptSecret(payload: string, encryptionKey: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== ENCRYPTION_VERSION) {
    throw new Error("Invalid encrypted secret format");
  }

  const key = deriveEncryptionKey(encryptionKey);
  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");

  if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES) {
    throw new Error("Invalid encrypted secret parameters");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f];
  }
  return output;
}

function decodeBase32(input: string): Buffer {
  const normalized = input.replace(/[\s=]+/g, "").toUpperCase();
  if (!normalized) {
    throw new Error("Base32 secret must not be empty");
  }

  let bits = 0;
  let value = 0;
  const out: number[] = [];

  for (const ch of normalized) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error("Invalid Base32 character in TOTP secret");
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(out);
}

/**
 * Generates an RFC 4648 Base32-encoded TOTP shared secret (default 20 random bytes / 160 bits).
 */
export function generateTotpSecretBase32(bytes = 20): string {
  return encodeBase32(randomBytes(bytes));
}

/**
 * Builds a standard `otpauth://totp/...` provisioning URI for authenticator apps.
 */
export function buildOtpAuthUrl(
  secretBase32: string,
  accountLabel = "owner",
  issuer = "AgentBrowser"
): string {
  const cleanSecret = secretBase32.replace(/[\s=]+/g, "").toUpperCase();
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}`;
  const params = new URLSearchParams({
    secret: cleanSecret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * Computes a 6-digit RFC 6238 / RFC 4226 TOTP code (HMAC-SHA1, 30s period).
 */
export function generateTotpCode(
  secretBase32: string,
  nowMs: number = Date.now()
): string {
  const key = decodeBase32(secretBase32);
  const counter = BigInt(Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const digest = createHmac("sha1", key).update(counterBuf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binaryCode =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const otp = binaryCode % 10 ** TOTP_DIGITS;
  return String(otp).padStart(TOTP_DIGITS, "0");
}

/**
 * Verifies a 6-digit TOTP code within `±windowSteps` 30-second time steps.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  nowMs: number = Date.now(),
  windowSteps = 1
): boolean {
  const normalized = code.replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(normalized)) {
    return false;
  }

  let matched = false;
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const candidate = generateTotpCode(
      secretBase32,
      nowMs + delta * TOTP_PERIOD_SECONDS * 1000
    );
    if (constantTimeEqual(candidate, normalized)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Computes a deterministic lowercase hex SHA-256 hash of a raw token.
 */
export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/**
 * Constant-time UTF-8 string comparison using `crypto.timingSafeEqual`.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Generates a cryptographically random 6-digit numeric verification code.
 */
export function generateRandomNumericCode(digits = 6): string {
  const value = randomInt(0, 10 ** digits);
  return String(value).padStart(digits, "0");
}
