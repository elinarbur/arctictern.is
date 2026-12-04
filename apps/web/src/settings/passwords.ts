import { randomBytes, scrypt, timingSafeEqual } from "crypto";

/**
 * Password hashes for what people type in: access rule logins (src/access/) and passwords on upload and secret
 * links (src/links/). scrypt, stored as "scrypt$<log2 N>$<r>$<p>$<salt>$<hash>" (base64url), so the cost can be
 * raised later without breaking old hashes.
 */

const N_LOG2 = 15;
const R = 8;
const P = 1;
const KEYLEN = 32;

const derive = (password: string, salt: Buffer, n_log2: number, r: number, p: number) =>
    new Promise<Buffer>((resolve, reject) =>
        scrypt(password.normalize("NFC"), salt, KEYLEN, { N: 2 ** n_log2, r, p, maxmem: 128 * 2 ** n_log2 * r * 2 }, (err, key) =>
            err ? reject(err) : resolve(key),
        ),
    );

export const hash_password = async (password: string) => {
    const salt = randomBytes(16);
    const key = await derive(password, salt, N_LOG2, R, P);
    return ["scrypt", N_LOG2, R, P, salt.toString("base64url"), key.toString("base64url")].join("$");
};

export const verify_password = async (password: string, stored: string | null | undefined) => {
    const parts = stored?.split("$");
    if (!parts || parts.length !== 6 || parts[0] !== "scrypt") return false;
    const [n, r, p] = parts.slice(1, 4).map(Number);
    if (!(n >= 10 && n <= 20 && r >= 1 && r <= 32 && p >= 1 && p <= 4)) return false;
    const expected = Buffer.from(parts[5], "base64url");
    const key = await derive(password, Buffer.from(parts[4], "base64url"), n, r, p);
    return key.length === expected.length && timingSafeEqual(key, expected);
};

/** A password to suggest: 20 characters from an alphabet without look-alikes. */
export const generate_password = (length = 20) => {
    const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const bytes = randomBytes(length * 2);
    let out = "";
    for (const b of bytes) {
        if (b < 256 - (256 % alphabet.length)) out += alphabet[b % alphabet.length];
        if (out.length === length) break;
    }
    return out;
};
