import {
    checkCsr,
    createAttributeCertificate,
    createAuthority,
    encodeCert,
    generateKeyPair,
    issueClientCertificate,
    keyIdOf,
    parseAttributeCertificate,
    privateKeyPem,
    signerFromPem,
    x509,
    type KeyType,
    type Signer,
} from "@arctictern/x509";
import { active_authority_row, create_authority, create_credential, type AuthorityRow, type CredentialRow } from "@/src/api/store";
import { decrypt, encrypt } from "@/src/settings/secrets";
import { createHash } from "crypto";

/**
 * Issuing API credentials. The API CA is created the first time it's needed (its key encrypted with
 * SETTINGS_ENCRYPTION_KEY); it signs two kinds of credential:
 *
 *   client certificate     for mTLS (mtls.arctictern.is/api) and CMS-signed requests. Its key is generated here
 *                          and handed over once, or comes from a CSR so it never leaves the client.
 *   attribute certificate  a bearer token for "Authorization: x509 <token>": holder DN, audience, roles and
 *                          groups, signed by the CA. Shown once; only its fingerprint is kept.
 */

const CA_NAME = "CN=Arctic Tern API CA, O=Arctic Tern ehf., C=IS";
const CA_DAYS = 3650;
const KEY_PURPOSE = "api_authorities.private_key";

/** Our API's audience: what attribute certificates must be "for" (targetInformation). */
export const api_audience = () => process.env.API_AUDIENCE ?? `${(process.env.PUBLIC_URL ?? "https://arctictern.is").replace(/\/+$/, "")}/api`;

/** The CA's signing key, from its encrypted row. */
export const authority_signer = async (row: AuthorityRow): Promise<Signer> => {
    const key = decrypt(row.private_key, KEY_PURPOSE);
    if (!key) throw new Error("The API CA's key can't be decrypted (has SETTINGS_ENCRYPTION_KEY changed?)");
    return signerFromPem(row.certificate, key);
};

/** The active API CA, made on first use. */
export const active_authority = async (): Promise<{ row: AuthorityRow; signer: Signer }> => {
    let row = await active_authority_row();
    if (!row) {
        const ca = await createAuthority({ name: CA_NAME, days: CA_DAYS });
        row = await create_authority({
            name: CA_NAME,
            certificate: ca.cert.toString("pem"),
            private_key: encrypt(ca.keyPem, KEY_PURPOSE),
            key_id: await keyIdOf(ca.cert),
            not_after: ca.cert.notAfter,
        });
    }
    return { row, signer: await authority_signer(row) };
};

export const sha256_hex = (der: Uint8Array) => createHash("sha256").update(der).digest("hex");
const serial_of = (hex: string) => hex.toLowerCase().replace(/^0+(?=.)/, "");

type Common = {
    name: string;
    description: string | null;
    holder_dn: string;
    roles: string[];
    groups: string[];
    audience: string[];
    days: number;
    created_by: string | null;
};

export type IssuedClientCertificate = { credential: CredentialRow; certificate_pem: string; private_key_pem: string | null };

/** A client certificate for a generated key (handed over once) or for the public key in a CSR. */
export const issue_client_certificate = async (
    opts: Common & { key: { generate: KeyType } | { csr_public_key: x509.PublicKey }; allow_mtls: boolean; allow_signed: boolean },
): Promise<IssuedClientCertificate> => {
    const { row: authority, signer } = await active_authority();
    let private_key_pem: string | null = null;
    let public_key: x509.PublicKey | CryptoKey;
    if ("generate" in opts.key) {
        const keys = await generateKeyPair(opts.key.generate);
        public_key = keys.publicKey;
        private_key_pem = await privateKeyPem(keys.privateKey);
    } else {
        public_key = opts.key.csr_public_key;
    }
    const cert = await issueClientCertificate({ issuer: signer, publicKey: public_key, subject: opts.holder_dn, days: opts.days });
    const der = new Uint8Array(cert.rawData);
    const credential = await create_credential({
        kind: "CLIENT_CERTIFICATE",
        name: opts.name,
        description: opts.description,
        authority_id: authority.id,
        holder_dn: cert.subject,
        roles: opts.roles,
        groups: opts.groups,
        audience: opts.audience,
        serial: serial_of(cert.serialNumber),
        fingerprint: sha256_hex(der),
        key_id: await keyIdOf(cert),
        certificate: cert.toString("pem"),
        key_source: "generate" in opts.key ? "generated" : "csr",
        allow_mtls: opts.allow_mtls,
        allow_signed: opts.allow_signed,
        not_before: cert.notBefore,
        not_after: cert.notAfter,
        created_by: opts.created_by,
    });
    return { credential, certificate_pem: cert.toString("pem"), private_key_pem };
};

export type IssuedAttributeCertificate = { credential: CredentialRow; token: string; der: Uint8Array };

/** An attribute certificate: the bearer token for "Authorization: x509 <token>". Only its fingerprint is kept. */
export const issue_attribute_certificate = async (opts: Common): Promise<IssuedAttributeCertificate> => {
    const { row: authority, signer } = await active_authority();
    const der = new Uint8Array(
        await createAttributeCertificate({
            signer,
            holder: { kind: "dn", value: opts.holder_dn },
            attributes: [...opts.roles.map((value) => ({ type: "role" as const, value })), ...opts.groups.map((value) => ({ type: "group" as const, value }))],
            minutes: Math.round(opts.days * 1440),
            targets: opts.audience,
        }),
    );
    // Parse back what was signed (normalised holder, exact validity, serial).
    const parsed = parseAttributeCertificate(der);
    const credential = await create_credential({
        kind: "ATTRIBUTE_CERTIFICATE",
        name: opts.name,
        description: opts.description,
        authority_id: authority.id,
        holder_dn: parsed.holders[0] ?? opts.holder_dn,
        roles: parsed.roles,
        groups: parsed.groups,
        audience: parsed.targets,
        serial: parsed.serial,
        fingerprint: sha256_hex(der),
        key_id: null,
        certificate: null,
        key_source: null,
        allow_mtls: false,
        allow_signed: false,
        not_before: parsed.notBefore,
        not_after: parsed.notAfter,
        created_by: opts.created_by,
    });
    return { credential, token: encodeCert(der), der };
};

export { checkCsr };
