import { decrypt, encrypt } from "@/src/settings/secrets";
import * as openpgp from "openpgp";
import path from "path";
import { Readable } from "stream";
import type { ReadableStream as WebReadableStream } from "stream/web";

/**
 * OpenPGP for upload and secret links. A link that encrypts gets its own key pair (curve25519, v4: GnuPG and
 * openpgp.js both read it): the public key is handed to whoever sends, the private key is kept encrypted with
 * SETTINGS_ENCRYPTION_KEY and only used in Bakvinnsla to decrypt. Or a link uses someone's own public key, and
 * only they can decrypt.
 *
 * Browsers encrypt with openpgp.js (served from node_modules at OPENPGP_BROWSER_PATH); curl users with gpg.
 */

export type LinkKeyPurpose = "upload_links.private_key" | "secret_links.private_key";

/** A new key pair for a link: the armored public key, and the private key encrypted for storage. */
export const make_link_key = async (label: string, purpose: LinkKeyPurpose) => {
    const { publicKey, privateKey } = await openpgp.generateKey({
        type: "curve25519",
        userIDs: [{ name: `Arctic Tern: ${label.replace(/[<>()]/g, "").slice(0, 60) || "link"}` }],
        format: "armored",
    });
    return { public_key: publicKey, private_key_enc: encrypt(privateKey, purpose) };
};

const private_key = async (stored: string, purpose: LinkKeyPurpose) => {
    const armored = decrypt(stored, purpose);
    if (!armored) throw new Error("the link's private key can't be decrypted (SETTINGS_ENCRYPTION_KEY changed?)");
    return openpgp.readPrivateKey({ armoredKey: armored });
};

/** "1234 5678 …": a key's fingerprint, grouped in fours like gpg prints it. */
const grouped = (hex: string) => hex.toUpperCase().replace(/(.{4})/g, "$1 ").trim();

export type KeyInfo = { fingerprint: string; user_ids: string[]; algorithm: string; created: Date; expires: Date | null };

export const key_info = async (armored: string): Promise<KeyInfo> => {
    const key = await openpgp.readKey({ armoredKey: armored });
    const expires = await key.getExpirationTime();
    const algo = key.getAlgorithmInfo();
    return {
        fingerprint: grouped(key.getFingerprint()),
        user_ids: key.getUserIDs(),
        algorithm: [algo.algorithm, "curve" in algo ? algo.curve : "bits" in algo ? algo.bits : null].filter(Boolean).join(" "),
        created: key.getCreationTime(),
        expires: expires instanceof Date ? expires : null,
    };
};

/** Checks a pasted public key: one key, public, able to encrypt now. The key re-armored, or why not. */
export const parse_public_key = async (text: string): Promise<{ ok: true; armored: string } | { ok: false; error: "unreadable" | "private" | "cannot_encrypt" }> => {
    let key: openpgp.Key;
    try {
        key = await openpgp.readKey({ armoredKey: text.trim() });
    } catch {
        return { ok: false, error: "unreadable" };
    }
    if (key.isPrivate()) return { ok: false, error: "private" };
    try {
        await key.getEncryptionKey();
    } catch {
        return { ok: false, error: "cannot_encrypt" };
    }
    return { ok: true, armored: key.armor() };
};

/** Whether `head` (the first bytes) starts an OpenPGP message: armored, or binary starting with a PKESK packet. */
export const looks_like_pgp = (head: Buffer) => {
    if (head.subarray(0, 27).toString("latin1") === "-----BEGIN PGP MESSAGE-----") return true;
    const b = head[0];
    // New format packet tag 1 (0xC1), old format tag 1 with any length type (0x84-0x87).
    return b === 0xc1 || (b >= 0x84 && b <= 0x87);
};

/** Text encrypted to a public key, armored (for secrets sent in plain text, e.g. by curl). */
export const encrypt_text = async (plain: string, public_key: string) =>
    openpgp.encrypt({
        message: await openpgp.createMessage({ text: plain }),
        encryptionKeys: await openpgp.readKey({ armoredKey: public_key }),
    }) as Promise<string>;

/** A secret's text, decrypted with the link's stored private key. */
export const decrypt_text = async (message: string, stored_private: string, purpose: LinkKeyPurpose) => {
    const { data } = await openpgp.decrypt({
        message: await openpgp.readMessage({ armoredMessage: message }),
        decryptionKeys: await private_key(stored_private, purpose),
    });
    return data as string;
};

/**
 * A stored file, decrypted as it streams. The data is passed on before the end of the message is reached and
 * its integrity checked (allowUnauthenticatedStream), so large files don't sit in memory; if the check fails at
 * the end the stream errors and the download is cut short.
 */
export const decrypt_stream = async (body: Readable, stored_private: string, purpose: LinkKeyPurpose): Promise<Readable> => {
    const { head, stream } = await peek(body, 27);
    const web = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
    const message = looks_like_pgp(head) && head[0] === 0x2d
        ? await openpgp.readMessage({ armoredMessage: web.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>) })
        : await openpgp.readMessage({ binaryMessage: web });
    const { data } = await openpgp.decrypt({
        message,
        decryptionKeys: await private_key(stored_private, purpose),
        format: "binary",
        config: { allowUnauthenticatedStream: true },
    });
    return Readable.fromWeb(data as unknown as WebReadableStream<Uint8Array>);
};

/** The first `n` bytes of a stream (or fewer if it's shorter), and a stream that still has all of it. */
export const peek = (body: Readable, n: number) =>
    new Promise<{ head: Buffer; stream: Readable }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const stop = () => body.off("data", on_data).off("end", on_end).off("error", reject);
        const on_end = () => {
            stop();
            const all = Buffer.concat(chunks);
            resolve({ head: all.subarray(0, n), stream: Readable.from(all.length ? [all] : []) });
        };
        const on_data = (chunk: Buffer) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size < n) return;
            stop();
            body.pause();
            const head = Buffer.concat(chunks);
            body.unshift(head);
            resolve({ head: head.subarray(0, n), stream: body });
        };
        body.on("data", on_data).on("end", on_end).on("error", reject);
    });

/** Where the browser build of openpgp.js is (served as /public/static/vendor/openpgp.min.mjs). */
export const OPENPGP_BROWSER_FILE = path.join(path.dirname(require.resolve("openpgp")), "..", "openpgp.min.mjs");
