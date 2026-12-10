import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const KEY       = Buffer.from(process.env.ENCRYPTION_KEY!, "hex"); // 32 bytes = 64 hex chars

export function encrypt(plaintext: string): string {
  const iv         = crypto.randomBytes(12);
  const cipher     = crypto.createCipheriv(ALGORITHM, KEY, iv);
  const encrypted  = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag    = cipher.getAuthTag();

  // Format: iv:authTag:encrypted (all hex)
  return `${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Reads both formats the dashboard (lib/auth/crypto.ts) can have written:
 * iv:authTag:data (legacy, ENCRYPTION_KEY) and v<N>:iv:authTag:data (version 1 =
 * ENCRYPTION_KEY, version N = ENCRYPTION_KEY_V<N>).
 */
export function decrypt(ciphertext: string): string {
  const parts = ciphertext.split(":");
  const version = /^v(\d+)$/.test(parts[0]!) ? Number(parts.shift()!.slice(1)) : 1;
  const [ivHex, authTagHex, encryptedHex] = parts;
  if (!ivHex || !authTagHex || !encryptedHex) throw new Error("Malformed ciphertext");
  const iv        = Buffer.from(ivHex, "hex");
  const authTag   = Buffer.from(authTagHex, "hex");
  const encrypted = Buffer.from(encryptedHex, "hex");
  const key       = version === 1 ? KEY : Buffer.from(process.env[`ENCRYPTION_KEY_V${version}`] ?? "", "hex");

  const decipher  = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function phoneKeyIndex(phone: string): string {
  const hex = process.env.HASH_KEY;
  if (!hex || Buffer.from(hex, "hex").length !== 32) throw new Error("HASH_KEY must be 64 hex characters");
  return crypto.createHmac("sha256", Buffer.from(hex, "hex")).update(`phoneKey:${phone.replace(/\D/g, "").slice(-9)}`).digest("hex");
}

/**
 * Encrypted phone + blind index of its last 9 digits for stores."RecoveryEvent".
 * Must produce the same index as the dashboard (lib/auth/crypto.ts): HMAC-SHA256 with the shared
 * HASH_KEY over `phoneKey:<last 9 digits>`. Never throws: a missing key only leaves the columns null,
 * so the webhook keeps logging events (the dashboard backfill fills them in later).
 */
export function phoneColumns(phone: string | null | undefined): { phoneEnc: string | null; phoneIdx: string | null } {
  try {
    const digits = (phone ?? "").replace(/\D/g, "");
    if (!phone) return { phoneEnc: null, phoneIdx: null };
    const phoneEnc = encrypt(phone);
    if (digits.length < 8) return { phoneEnc, phoneIdx: null };
    const hex = process.env.HASH_KEY;
    if (!hex || Buffer.from(hex, "hex").length !== 32) return { phoneEnc, phoneIdx: null };
    const phoneIdx = crypto.createHmac("sha256", Buffer.from(hex, "hex")).update(`phoneKey:${digits.slice(-9)}`).digest("hex");
    return { phoneEnc, phoneIdx };
  } catch {
    return { phoneEnc: null, phoneIdx: null };
  }
}

/** The phone from phoneEnc, else the plain column (dropped once every reader uses phoneEnc). */
export function plainPhone(row: { phone: string; phoneEnc: string | null }): string {
  if (!row.phoneEnc) return row.phone;
  try {
    return decrypt(row.phoneEnc);
  } catch (e) {
    console.error(`[pii] cannot decrypt phoneEnc: ${e instanceof Error ? e.message : e}`);
    return row.phone;
  }
}
