import { deploy_env } from "@/src/portal/auth/deploy-env";
import { generateKeyPairSync, randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import forge from "node-forge";
import path from "path";

/**
 * A throwaway certificate authority for the staff portal's mTLS in development and staging.
 *
 * On first use it creates, in PORTAL_DEV_CA_DIR (default .dev-ca/, git- and docker-ignored):
 *   ca.crt / ca.key           the CA (trust ca.crt in your OS/browser to avoid HTTPS warnings)
 *   server.crt / server.key   HTTPS certificate for the portal port (localhost + PORTAL_TLS_HOSTNAMES)
 *   clients/*.p12             staff certificates issued by `pnpm portal:cert`
 *
 * It refuses to do anything when DEPLOY_ENV is production, and this module is only ever loaded lazily
 * from the non-production branch of src/portal/auth/mtls.ts.
 */

const assert_not_production = () => {
    if (deploy_env() === "production") {
        throw new Error("The development CA must never be used in production");
    }
};

export const dev_ca_dir = () => path.resolve(process.env.PORTAL_DEV_CA_DIR ?? ".dev-ca");

const file = (name: string) => path.join(dev_ca_dir(), name);
const write_secret = (name: string, contents: string | Buffer) => writeFileSync(file(name), contents, { mode: 0o600 });

const new_keys = () => {
    const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const key = forge.pki.privateKeyFromPem(privateKey) as forge.pki.rsa.PrivateKey;
    return { key, public_key: forge.pki.rsa.setPublicKey(key.n, key.e), pem: privateKey };
};

// Positive 128-bit serial (leading byte < 0x80).
const serial = () => "0" + (randomBytes(16).readUInt8(0) & 0x7) + randomBytes(15).toString("hex");

const validity = (cert: forge.pki.Certificate, days: number) => {
    cert.validity.notBefore = new Date(Date.now() - 60 * 60 * 1000);
    cert.validity.notAfter = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
};

type Ca = { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey; cert_pem: string };

const load_or_create_ca = (): Ca => {
    if (existsSync(file("ca.crt")) && existsSync(file("ca.key"))) {
        const cert_pem = readFileSync(file("ca.crt"), "utf8");
        return {
            cert: forge.pki.certificateFromPem(cert_pem),
            key: forge.pki.privateKeyFromPem(readFileSync(file("ca.key"), "utf8")) as forge.pki.rsa.PrivateKey,
            cert_pem,
        };
    }

    const { key, public_key, pem } = new_keys();
    const cert = forge.pki.createCertificate();
    cert.publicKey = public_key;
    cert.serialNumber = serial();
    validity(cert, 5 * 365);
    const subject = [
        { name: "commonName", value: `Arctic Tern DEVELOPMENT Portal CA (${deploy_env()})` },
        { name: "organizationName", value: "Arctic Tern ehf. (not for production)" },
    ];
    cert.setSubject(subject);
    cert.setIssuer(subject);
    cert.setExtensions([
        { name: "basicConstraints", cA: true, pathLenConstraint: 0, critical: true },
        { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
        { name: "subjectKeyIdentifier" },
    ]);
    cert.sign(key, forge.md.sha256.create());

    const cert_pem = forge.pki.certificateToPem(cert);
    write_secret("ca.key", pem);
    writeFileSync(file("ca.crt"), cert_pem);
    console.log(`[portal] created development CA in ${dev_ca_dir()}`);
    return { cert, key, cert_pem };
};

const hostnames = () => [
    "localhost",
    ...(process.env.PORTAL_TLS_HOSTNAMES ?? "")
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean),
];

const issue = (ca: Ca, subject_cn: string, days: number, extensions: object[]) => {
    const { key, public_key, pem } = new_keys();
    const cert = forge.pki.createCertificate();
    cert.publicKey = public_key;
    cert.serialNumber = serial();
    validity(cert, days);
    // Mark it UTF8String explicitly (forge then encodes it); otherwise "í" ends up as a lone Latin-1 byte.
    cert.setSubject([{ name: "commonName", value: subject_cn, valueTagClass: forge.asn1.Type.UTF8 as never }]);
    cert.setIssuer(ca.cert.subject.attributes);
    cert.setExtensions([
        { name: "basicConstraints", cA: false, critical: true },
        { name: "authorityKeyIdentifier", keyIdentifier: ca.cert.generateSubjectKeyIdentifier().getBytes() },
        ...extensions,
    ]);
    cert.sign(ca.key, forge.md.sha256.create());
    return { cert, key, key_pem: pem, cert_pem: forge.pki.certificateToPem(cert) };
};

/** The CA plus an HTTPS certificate for the portal port, created on first run (and re-issued if the hostnames change). */
export const ensure_dev_ca = () => {
    assert_not_production();
    mkdirSync(dev_ca_dir(), { recursive: true, mode: 0o700 });
    const ca = load_or_create_ca();

    const names = hostnames();
    const names_file = file("server.hostnames");
    const current = existsSync(names_file) ? readFileSync(names_file, "utf8") : "";

    if (!existsSync(file("server.crt")) || !existsSync(file("server.key")) || current !== names.join(",")) {
        const server = issue(ca, names[0], 397, [
            { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
            { name: "extKeyUsage", serverAuth: true },
            {
                name: "subjectAltName",
                altNames: [...names.map((value) => ({ type: 2, value })), { type: 7, ip: "127.0.0.1" }, { type: 7, ip: "::1" }],
            },
        ]);
        write_secret("server.key", server.key_pem);
        writeFileSync(file("server.crt"), server.cert_pem);
        writeFileSync(names_file, names.join(","));
    }

    return {
        ca_cert_pem: ca.cert_pem,
        server_cert_pem: readFileSync(file("server.crt"), "utf8"),
        server_key_pem: readFileSync(file("server.key"), "utf8"),
    };
};

/** A random session secret kept next to the CA, so portal sessions survive dev server restarts. */
export const dev_session_secret = () => {
    assert_not_production();
    mkdirSync(dev_ca_dir(), { recursive: true, mode: 0o700 });
    if (!existsSync(file("session.secret"))) write_secret("session.secret", randomBytes(32).toString("hex"));
    return readFileSync(file("session.secret"), "utf8").trim();
};

/** A random key for encrypting integration secrets (src/settings/secrets.ts), kept next to the CA like the session secret. */
export const dev_settings_key = () => {
    assert_not_production();
    mkdirSync(dev_ca_dir(), { recursive: true, mode: 0o700 });
    if (!existsSync(file("settings.key"))) write_secret("settings.key", randomBytes(32).toString("hex"));
    return readFileSync(file("settings.key"), "utf8").trim();
};

/** A staff client certificate as a password-protected .p12 for importing into a browser / OS keychain. */
export const issue_client_cert = (input: { name: string; email?: string; days?: number }) => {
    ensure_dev_ca();
    const ca = load_or_create_ca();
    const client = issue(ca, input.name, input.days ?? 365, [
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
        { name: "extKeyUsage", clientAuth: true },
        ...(input.email ? [{ name: "subjectAltName", altNames: [{ type: 1, value: input.email }] }] : []),
    ]);

    const password = randomBytes(9).toString("base64url");
    const p12 = forge.pkcs12.toPkcs12Asn1(client.key, [client.cert, ca.cert], password, {
        algorithm: "3des",
        friendlyName: `${input.name} (Arctic Tern dev)`,
    });

    const slug =
        input.name
            .toLowerCase()
            .replace(/ð/g, "d")
            .replace(/þ/g, "th")
            .replace(/æ/g, "ae")
            .normalize("NFKD")
            .replace(/[̀-ͯ]/g, "")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "") || "staff";
    mkdirSync(file("clients"), { recursive: true, mode: 0o700 });
    const out = file(path.join("clients", `${slug}-${client.cert.serialNumber.slice(0, 8)}.p12`));
    writeFileSync(out, Buffer.from(forge.asn1.toDer(p12).getBytes(), "binary"), { mode: 0o600 });

    const fingerprint = forge.md.sha256.create().update(forge.asn1.toDer(forge.pki.certificateToAsn1(client.cert)).getBytes()).digest().toHex();
    return { path: out, password, fingerprint, ca_path: file("ca.crt"), valid_to: client.cert.validity.notAfter };
};
