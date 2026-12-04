import { deploy_env } from "@/src/portal/auth/deploy-env";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";

/**
 * Encryption for secrets kept in the database (Payday client secret, Verifone API keys): AES-256-GCM with
 * SETTINGS_ENCRYPTION_KEY (32 bytes as 64 hex characters or base64; `openssl rand -hex 32`). Outside production
 * a key is generated and kept next to the development CA when the variable isn't set.
 *
 * Stored as "v1:<base64 of iv | tag | ciphertext>". `purpose` (e.g. "verifone_credentials.api_key") is bound in as
 * associated data, so a value copied into another column doesn't decrypt.
 *
 * Losing the key means re-entering the secrets in Bakvinnsla; nothing else is lost.
 */

export class SecretsKeyError extends Error {}

let cached: Buffer | null = null;

const parse_key = (text: string) => {
    const t = text.trim();
    const key = /^[0-9a-fA-F]{64}$/.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
    if (key.length !== 32) throw new SecretsKeyError("SETTINGS_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64)");
    return key;
};

const key = () => {
    if (cached) return cached;
    const configured = process.env.SETTINGS_ENCRYPTION_KEY;
    if (configured) return (cached = parse_key(configured));
    if (deploy_env() === "production") throw new SecretsKeyError("SETTINGS_ENCRYPTION_KEY is not set");
    // Loaded lazily so production never touches the development CA code.
    const { dev_settings_key } = require("@/src/portal/auth/dev-ca") as typeof import("@/src/portal/auth/dev-ca");
    return (cached = parse_key(dev_settings_key()));
};

/** Whether secrets can be saved and read here (the key is available). */
export const secrets_available = () => {
    try {
        key();
        return true;
    } catch {
        return false;
    }
};

export const encrypt = (plain: string, purpose: string) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key(), iv);
    cipher.setAAD(Buffer.from(purpose));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return `v1:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")}`;
};

/** The plain text, or null if it can't be decrypted (wrong or missing key, damaged value). */
export const decrypt = (stored: string, purpose: string) => {
    try {
        if (!stored.startsWith("v1:")) return null;
        const raw = Buffer.from(stored.slice(3), "base64");
        const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
        decipher.setAAD(Buffer.from(purpose));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
        return null;
    }
};

/** "••••a1b2": enough to recognise a saved secret without showing it. */
export const hint = (plain: string | null) => (plain ? `••••${plain.slice(-4)}` : null);

/** HMAC-SHA256 under a key derived from SETTINGS_ENCRYPTION_KEY for `purpose` (e.g. signing cookies), base64url. */
export const sign = (data: string, purpose: string) =>
    createHmac("sha256", createHmac("sha256", key()).update(`sign:${purpose}`).digest()).update(data).digest("base64url");
