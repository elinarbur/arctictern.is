import {
    checkCsr,
    createAttributeCertificate,
    createAuthority,
    createCaRequest,
    encodeCert,
    generateKeyPair,
    issuedBy,
    issueClientCertificate,
    keyIdOf,
    parseAttributeCertificate,
    pemBlocks,
    privateKeyPem,
    sameKey,
    signerFromPem,
    toPem,
    x509,
    type KeyType,
    type Signer,
} from "@arctictern/x509";
import {
    can_issue,
    create_authority,
    create_credential,
    default_authority,
    is_revoked,
    revoke_credential,
    get_authority,
    list_authorities,
    update_authority,
    type AuthorityRow,
    type CredentialRow,
} from "@/src/api/store";
import { decrypt, encrypt } from "@/src/settings/secrets";
import { createHash } from "crypto";

/**
 * Issuing API credentials, and the CAs that sign them. A CA is either:
 *
 *   self-signed   made here, key and certificate (the first one is made automatically when it's first needed)
 *   external      the key is made here with a CSR; your own root signs it and the certificate is attached here
 *                 (`attach_certificate`). Until then it's pending and can't sign anything.
 *
 * Every CA's key is stored encrypted with SETTINGS_ENCRYPTION_KEY. CAs sign two kinds of credential:
 *
 *   client certificate     for mTLS (mtls.arctictern.is/api) and CMS-signed requests. Its key is generated here
 *                          and handed over once, or comes from a CSR so it never leaves the client.
 *   attribute certificate  a bearer token for "Authorization: x509 <token>": holder DN, audience, roles and
 *                          groups, signed by the CA. Kept encrypted, so it can be viewed and downloaded again here.
 */

const DEFAULT_CA_NAME = "CN=Arctic Tern API CA, O=Arctic Tern ehf., C=IS";
const KEY_PURPOSE = "api_authorities.private_key";
const TOKEN_PURPOSE = "api_credentials.token";

/** Our API's audience: what attribute certificates must be "for" (targetInformation). */
export const api_audience = () => process.env.API_AUDIENCE ?? `${(process.env.PUBLIC_URL ?? "https://arctictern.is").replace(/\/+$/, "")}/api`;

export const sha256_hex = (der: Uint8Array) => createHash("sha256").update(der).digest("hex");
const serial_of = (hex: string) => hex.toLowerCase().replace(/^0+(?=.)/, "");

// ---- CAs --------------------------------------------------------------------------------------------

/** The CA's signing key, from its encrypted row. */
export const authority_signer = async (row: AuthorityRow): Promise<Signer> => {
    const key = decrypt(row.private_key, KEY_PURPOSE);
    if (!key) throw new Error("The API CA's key can't be decrypted (has SETTINGS_ENCRYPTION_KEY changed?)");
    if (!row.certificate) throw new Error("This CA has no certificate yet");
    return signerFromPem(row.certificate, key);
};

export const create_self_signed_authority = async (opts: { name: string; key_type: KeyType; days: number; make_default: boolean }) => {
    const ca = await createAuthority({ name: opts.name, days: opts.days, keyType: opts.key_type });
    return create_authority(
        {
            kind: "SELF_SIGNED",
            name: ca.cert.subject,
            certificate: ca.cert.toString("pem"),
            csr: null,
            chain: null,
            private_key: encrypt(ca.keyPem, KEY_PURPOSE),
            key_type: opts.key_type,
            key_id: await keyIdOf(ca.cert),
            not_after: ca.cert.notAfter,
        },
        opts.make_default,
    );
};

/** A CA whose certificate your own root will sign: key + CSR now, certificate later. */
export const create_external_authority = async (opts: { name: string; key_type: KeyType; make_default: boolean }) => {
    const req = await createCaRequest({ name: opts.name, keyType: opts.key_type });
    // The key ID of the key itself; replaced by the signed certificate's SKI (which the root may set) on attach.
    const key_id = Buffer.from(await req.csr.publicKey.getKeyIdentifier()).toString("hex");
    return create_authority(
        {
            kind: "EXTERNAL",
            name: req.csr.subject,
            certificate: null,
            csr: req.csr.toString("pem"),
            chain: null,
            private_key: encrypt(req.keyPem, KEY_PURPOSE),
            key_type: opts.key_type,
            key_id,
            not_after: null,
        },
        opts.make_default,
    );
};

export type AttachError = "no_certificate" | "wrong_key" | "not_ca" | "no_cert_sign" | "expired" | "chain_mismatch";

/**
 * Attaches the certificate your root signed for an EXTERNAL CA. The pasted text may be a bundle: the certificate
 * for our key is the CA's, the rest is kept as its chain (and must actually sign it, if its issuer is there).
 */
export const attach_certificate = async (authority: AuthorityRow, bundle: string): Promise<{ ok: true } | { ok: false; error: AttachError }> => {
    const certs = pemBlocks(bundle).map((der) => new x509.X509Certificate(new Uint8Array(der)));
    if (!certs.length) return { ok: false, error: "no_certificate" };
    const csr = new x509.Pkcs10CertificateRequest(authority.csr!);
    let own: x509.X509Certificate | undefined;
    for (const c of certs) if (await sameKey(c.publicKey, csr.publicKey)) own = c;
    if (!own) return { ok: false, error: "wrong_key" };
    const basic = own.getExtension(x509.BasicConstraintsExtension);
    if (!basic?.ca) return { ok: false, error: "not_ca" };
    const usage = own.getExtension(x509.KeyUsagesExtension);
    if (usage && !(usage.usages & x509.KeyUsageFlags.keyCertSign)) return { ok: false, error: "no_cert_sign" };
    if (own.notAfter < new Date()) return { ok: false, error: "expired" };
    const chain = certs.filter((c) => c !== own);
    const parent = chain.find((c) => c.subject === own!.issuer);
    if (parent && !(await issuedBy(own, parent))) return { ok: false, error: "chain_mismatch" };

    await update_authority(authority.id, {
        name: own.subject,
        certificate: own.toString("pem"),
        chain: chain.length ? chain.map((c) => c.toString("pem")).join("") : null,
        key_id: await keyIdOf(own),
        not_after: own.notAfter,
    });
    return { ok: true };
};

/**
 * The CA to issue with: the one asked for (if it can issue), else the default. With no CAs at all, a self-signed
 * default is made, so issuing the first key needs no setup.
 */
export const issuing_authority = async (id?: string | null): Promise<{ row: AuthorityRow; signer: Signer }> => {
    const chosen = id ? await get_authority(id) : null;
    let row = chosen && can_issue(chosen) ? chosen : await default_authority();
    if (!row && !(await list_authorities()).length) {
        row = await create_self_signed_authority({ name: DEFAULT_CA_NAME, key_type: "ec-p256", days: 3650, make_default: true });
    }
    if (!row) throw new Error("No CA can issue credentials: make one, or make one the default");
    return { row, signer: await authority_signer(row) };
};

// ---- Credentials ------------------------------------------------------------------------------------

type Common = {
    authority_id: string | null;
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

type Renewal = { allow_renew?: boolean; renew_days?: number; renewed_from_id?: string | null; key_source?: string };

/** A client certificate for a generated key (handed over once) or for the public key in a CSR. */
export const issue_client_certificate = async (
    opts: Common & Renewal & { key: { generate: KeyType } | { csr_public_key: x509.PublicKey }; allow_mtls: boolean; allow_signed: boolean },
): Promise<IssuedClientCertificate> => {
    const { row: authority, signer } = await issuing_authority(opts.authority_id);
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
        token: null,
        key_source: opts.key_source ?? ("generate" in opts.key ? "generated" : "csr"),
        allow_mtls: opts.allow_mtls,
        allow_signed: opts.allow_signed,
        allow_renew: opts.allow_renew ?? false,
        renew_days: opts.renew_days ?? 14,
        renewed_from_id: opts.renewed_from_id ?? null,
        not_before: cert.notBefore,
        not_after: cert.notAfter,
        created_by: opts.created_by,
    });
    return { credential, certificate_pem: cert.toString("pem"), private_key_pem };
};

export type IssuedAttributeCertificate = { credential: CredentialRow; token: string; der: Uint8Array };

/** An attribute certificate: the bearer token for "Authorization: x509 <token>". */
export const issue_attribute_certificate = async (opts: Common): Promise<IssuedAttributeCertificate> => {
    const { row: authority, signer } = await issuing_authority(opts.authority_id);
    const der = new Uint8Array(
        await createAttributeCertificate({
            signer,
            holder: { kind: "dn", value: opts.holder_dn },
            attributes: [...opts.roles.map((value) => ({ type: "role" as const, value })), ...opts.groups.map((value) => ({ type: "group" as const, value }))],
            // Never past the CA's own expiry.
            minutes: Math.min(Math.round(opts.days * 1440), Math.floor((authority.not_after!.getTime() - Date.now()) / 60_000)),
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
        token: encrypt(toPem(der, "ATTRIBUTE CERTIFICATE"), TOKEN_PURPOSE),
        key_source: null,
        allow_mtls: false,
        allow_signed: false,
        allow_renew: false,
        renew_days: 14,
        renewed_from_id: null,
        not_before: parsed.notBefore,
        not_after: parsed.notAfter,
        created_by: opts.created_by,
    });
    return { credential, token: encodeCert(der), der };
};

// ---- Renewal ----------------------------------------------------------------------------------------

/** How long the old certificate keeps working after it's been renewed: time to roll the new one out. */
export const RENEWAL_OVERLAP_MS = 60 * 60_000;

/** When `c` may start renewing itself. */
export const renewal_opens = (c: CredentialRow) => new Date(c.not_after.getTime() - c.renew_days * 86_400_000);

export type RenewError = "not_renewable" | "too_early" | "already_renewed" | "same_key";

/**
 * A client certificate renewing itself: the holder proved it has the current key (it authenticated with it) and
 * sends a CSR for a new key. The new certificate gets the same name, holder, roles, groups, audience and uses, for
 * the same length of time; the old one is revoked RENEWAL_OVERLAP_MS later. Bearer tokens can't renew themselves:
 * whoever has one could keep it alive forever.
 */
export const renew_client_certificate = async (
    current: CredentialRow,
    public_key: x509.PublicKey,
    now = new Date(),
): Promise<{ ok: true; issued: IssuedClientCertificate; chain_pem: string; old_revoked_at: Date } | { ok: false; error: RenewError; opens?: Date }> => {
    if (current.kind !== "CLIENT_CERTIFICATE" || !current.allow_renew || is_revoked(current, now)) return { ok: false, error: "not_renewable" };
    if (current.revoked_at) return { ok: false, error: "already_renewed" };
    if (now < renewal_opens(current)) return { ok: false, error: "too_early", opens: renewal_opens(current) };
    const new_key_id = Buffer.from(await public_key.getKeyIdentifier()).toString("hex");
    if (new_key_id === current.key_id) return { ok: false, error: "same_key" };

    const old_authority = await get_authority(current.authority_id);
    const issued = await issue_client_certificate({
        authority_id: old_authority && can_issue(old_authority) ? old_authority.id : null,
        name: current.name,
        description: current.description,
        holder_dn: current.holder_dn,
        roles: current.roles,
        groups: current.groups,
        audience: current.audience,
        days: Math.max(1, Math.round((current.not_after.getTime() - current.not_before.getTime()) / 86_400_000)),
        created_by: null,
        key: { csr_public_key: public_key },
        key_source: "renewal",
        allow_mtls: current.allow_mtls,
        allow_signed: current.allow_signed,
        allow_renew: true,
        renew_days: current.renew_days,
        renewed_from_id: current.id,
    });
    const old_revoked_at = new Date(now.getTime() + RENEWAL_OVERLAP_MS);
    await revoke_credential(current.id, old_revoked_at);
    const authority = (await get_authority(issued.credential.authority_id))!;
    return { ok: true, issued, chain_pem: (authority.certificate ?? "") + (authority.chain ?? ""), old_revoked_at };
};

/** A stored bearer token, decrypted: its DER (for viewing) and its x509url form (what goes in the header). */
export const credential_token = (c: CredentialRow) => {
    if (!c.token) return null;
    const pem = decrypt(c.token, TOKEN_PURPOSE);
    const der = pem ? pemBlocks(pem, "ATTRIBUTE CERTIFICATE")[0] : null;
    return der ? { pem: pem!, der: new Uint8Array(der), encoded: encodeCert(der) } : null;
};

export { checkCsr };
