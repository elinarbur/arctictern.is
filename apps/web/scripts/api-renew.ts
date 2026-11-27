/**
 * Renews an API client certificate before it expires: makes a new key, asks the API for a certificate for it
 * (authenticated with the current one), and swaps the files. Run it daily (cron, systemd timer); it does nothing
 * until the key's renewal window opens (see "Má endurnýja sig sjálfur" in Bakvinnsla → Stillingar → API lyklar).
 * Also the reference for agents doing the same in Go or Rust:
 *
 *   1. GET  /api/whoami                → renewal.allowed, renewal.opens
 *   2. make a new key + a CSR for it (any subject: the certificate keeps the old one's)
 *   3. POST /api/credentials/renew     body: the CSR (PEM), authenticated with the current certificate
 *      ← 201 { certificate, chain, credential: { expires }, previous: { revoked_at } }
 *   4. start using the new key + certificate before previous.revoked_at (an hour)
 *
 *   pnpm api:renew --cert client.pem --key client.key https://arctictern.is/api
 *   pnpm api:renew --mtls --cert client.pem --key client.key https://mtls.arctictern.is/api
 *
 * Options: --key-type ec-p256|ec-p384|ed25519|rsa-2048|rsa-4096 (default ec-p256), --force (renew now even if the
 * window hasn't opened; the API still refuses), --insecure (don't check the server's TLS certificate).
 * The old files are kept as <file>.old. Exit codes: 0 renewed or nothing to do, 1 refused, 2 usage/network.
 */
import { algorithmFor, createSignedData, encodeCert, generateKeyPair, KEY_TYPES, privateKeyPem, signerFromPem, x509, type KeyType } from "@arctictern/x509";
import { canonical_request } from "@/src/api/auth";
import { copyFileSync, readFileSync, renameSync, writeFileSync } from "fs";
import http from "http";
import https from "https";
import { parseArgs } from "util";

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        cert: { type: "string" },
        key: { type: "string" },
        mtls: { type: "boolean", default: false },
        "key-type": { type: "string", default: "ec-p256" },
        force: { type: "boolean", default: false },
        insecure: { type: "boolean", default: false },
    },
});

const fail = (msg: string, code = 2): never => {
    console.error(msg);
    process.exit(code);
};

const base = (positionals[0] ?? fail("Give the API's URL, e.g. https://arctictern.is/api")).replace(/\/+$/, "");
const cert_path = values.cert ?? fail("Give --cert");
const key_path = values.key ?? fail("Give --key");
const key_type = values["key-type"] as KeyType;
if (!(KEY_TYPES as readonly string[]).includes(key_type)) fail(`--key-type: one of ${KEY_TYPES.join(", ")}`);

type Reply = { status: number; json: Record<string, any> };

/** One API call with the current certificate: over mTLS, or as a signed request. */
const call = async (method: string, path: string, body = ""): Promise<Reply> => {
    const url = new URL(base + path);
    const cert = readFileSync(cert_path, "utf8");
    const key = readFileSync(key_path, "utf8");
    const data = Buffer.from(body, "utf8");
    const headers: Record<string, string> = { "Content-Length": String(data.length) };
    if (data.length) headers["Content-Type"] = "application/pkcs10";
    if (!values.mtls) {
        const der = await createSignedData({
            signer: await signerFromPem(cert, key),
            content: canonical_request(method, url.pathname + url.search, url.host, data),
            detached: true,
        });
        headers.Authorization = `x509 ${encodeCert(der)}`;
    }
    const lib = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
        const req = lib.request(url, { method, headers, ...(values.mtls ? { cert, key } : {}), rejectUnauthorized: !values.insecure }, (res) => {
            let out = "";
            res.on("data", (c) => (out += c));
            res.on("end", () => {
                try {
                    resolve({ status: res.statusCode ?? 0, json: JSON.parse(out) });
                } catch {
                    resolve({ status: res.statusCode ?? 0, json: { raw: out } });
                }
            });
        });
        req.on("error", reject);
        req.end(data);
    });
};

/** Writes `text` next to `path`, then swaps it in (the old file is kept as .old). */
const replace = (path: string, text: string) => {
    writeFileSync(`${path}.new`, text, { mode: 0o600 });
    copyFileSync(path, `${path}.old`);
    renameSync(`${path}.new`, path);
};

(async () => {
    const who = await call("GET", "/whoami").catch((e) => fail(String(e)));
    if (who.status !== 200) fail(`whoami: HTTP ${who.status} ${JSON.stringify(who.json)}`, 1);
    const renewal = who.json.renewal;
    if (!renewal?.allowed) fail(`${who.json.credential?.name}: this key may not renew itself (turn it on in Bakvinnsla)`, 1);
    if (renewal.renewed) fail(`${who.json.credential?.name}: already renewed; use the new certificate`, 1);
    const opens = new Date(renewal.opens);
    if (!values.force && opens > new Date()) {
        console.log(`${who.json.credential.name}: valid until ${who.json.credential.expires}; renewal opens ${renewal.opens}. Nothing to do.`);
        return;
    }

    const keys = await generateKeyPair(key_type);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
        name: new x509.X509Certificate(readFileSync(cert_path, "utf8")).subject,
        keys,
        signingAlgorithm: algorithmFor(key_type).sign,
    });
    const reply = await call("POST", "/credentials/renew", csr.toString("pem")).catch((e) => fail(String(e)));
    if (reply.status !== 201) fail(`renew: HTTP ${reply.status} ${JSON.stringify(reply.json)}`, 1);

    // Key first: a certificate without its key is useless, the reverse just means trying again.
    replace(key_path, await privateKeyPem(keys.privateKey));
    replace(cert_path, reply.json.certificate);
    console.log(`${reply.json.credential.name}: renewed, valid until ${reply.json.credential.expires}.`);
    console.log(`The previous certificate stops working at ${reply.json.previous.revoked_at}. Old files: ${cert_path}.old, ${key_path}.old`);
})();
