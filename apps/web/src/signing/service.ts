import { decrypt, encrypt } from "@/src/settings/secrets";
import {
    CA_KEY_PURPOSE,
    CERT_KEY_PURPOSE,
    certificate_by_fingerprint,
    certificate_status,
    create_authority,
    create_certificate,
    list_authorities,
    type CertificateStatus,
    type SigningAuthorityRow,
    type SigningCertificateRow,
} from "@/src/signing/store";
import {
    checkCsr,
    createAuthority,
    createSignedData,
    dnEscape,
    generateKeyPair,
    inspectSignedData,
    issueDocumentSigningCertificate,
    issuedBy,
    keyIdOf,
    pemBlocks,
    privateKeyPem,
    signerFromPem,
    verifySignedData,
    x509,
    type KeyType,
    type SignerId,
} from "@arctictern/x509";
import { createHash } from "crypto";

/**
 * Document signing with CMS (RFC 5652) SignedData: a detached signature (.p7s) next to the document, or the
 * document wrapped in the signature (.p7m). Signer certificate and CA are embedded, so anyone can check it with
 *
 *   openssl cms -verify -binary -inform DER -in skjal.pdf.p7s -content skjal.pdf -CAfile ca.pem -out /dev/null
 *
 * Not PAdES: the signature isn't inside the PDF, so PDF readers don't show it.
 */

/** Key types offered here. Not Ed25519: OpenSSL's CMS code and PDF readers don't verify it. */
export const SIGNING_KEY_TYPES = ["ec-p256", "ec-p384", "rsa-2048", "rsa-4096"] as const satisfies readonly KeyType[];
export type SigningKeyType = (typeof SIGNING_KEY_TYPES)[number];

export const is_signing_key_type = (v: string): v is SigningKeyType =>
    (SIGNING_KEY_TYPES as readonly string[]).includes(v);

const sha256_hex = (b: Uint8Array | ArrayBuffer) =>
    createHash("sha256")
        .update(Buffer.from(b as ArrayBuffer))
        .digest("hex");

/** "CN=x, OU=y, O=z, C=IS" from the parts that are set. */
export const build_dn = (p: { cn: string; ou?: string | null; o?: string | null; c?: string | null }) =>
    [
        `CN=${dnEscape(p.cn)}`,
        p.ou ? `OU=${dnEscape(p.ou)}` : null,
        p.o ? `O=${dnEscape(p.o)}` : null,
        p.c ? `C=${dnEscape(p.c)}` : null,
    ]
        .filter(Boolean)
        .join(", ");

/** The first value of an attribute in a DN, e.g. dn_value(name, "O"). */
export const dn_value = (dn: string, type: string) => {
    for (const rdn of new x509.Name(dn).toJSON())
        for (const [k, v] of Object.entries(rdn)) if (k === type) return v[0] ?? null;
    return null;
};

export const new_authority = async (opts: {
    dn: string;
    days: number;
    key_type: SigningKeyType;
    created_by: string | null;
}) => {
    const ca = await createAuthority({ name: opts.dn, days: opts.days, keyType: opts.key_type });
    return create_authority({
        name: ca.cert.subject,
        certificate: ca.cert.toString("pem"),
        private_key: encrypt(ca.keyPem, CA_KEY_PURPOSE),
        key_type: opts.key_type,
        key_id: await keyIdOf(ca.cert),
        not_after: ca.cert.notAfter,
        created_by: opts.created_by,
    });
};

export type IssueInput = {
    cn: string;
    ou: string | null;
    o: string | null;
    c: string | null;
    email: string | null;
    days: number;
    /** A key is made here (and kept encrypted), or the public key comes from a CSR (and the key stays with its owner). */
    key: { type: SigningKeyType } | { csr: x509.PublicKey };
    created_by: string | null;
};

export class KeyUnavailableError extends Error {}

const authority_signer = async (a: SigningAuthorityRow) => {
    const pem = a.private_key ? decrypt(a.private_key, CA_KEY_PURPOSE) : null;
    if (!pem) throw new KeyUnavailableError("CA key unavailable");
    return signerFromPem(a.certificate, pem);
};

export const issue_certificate = async (
    authority: SigningAuthorityRow,
    input: IssueInput,
): Promise<SigningCertificateRow> => {
    const issuer = await authority_signer(authority);
    const subject = build_dn({ cn: input.cn, ou: input.ou, o: input.o, c: input.c });

    let publicKey: x509.PublicKey | CryptoKey;
    let key_pem: string | null = null;
    let key_type: string | null = null;
    if ("type" in input.key) {
        const keys = await generateKeyPair(input.key.type);
        publicKey = keys.publicKey;
        key_pem = await privateKeyPem(keys.privateKey);
        key_type = input.key.type;
    } else {
        publicKey = input.key.csr;
    }

    const cert = await issueDocumentSigningCertificate({
        issuer,
        publicKey,
        subject,
        email: input.email ?? undefined,
        days: input.days,
    });
    return create_certificate({
        authority_id: authority.id,
        subject: cert.subject,
        common_name: input.cn,
        organization: input.o,
        organizational_unit: input.ou,
        email: input.email,
        certificate: cert.toString("pem"),
        private_key: key_pem ? encrypt(key_pem, CERT_KEY_PURPOSE) : null,
        key_type,
        serial: cert.serialNumber.toLowerCase(),
        fingerprint: sha256_hex(cert.rawData),
        key_id: await keyIdOf(cert),
        not_before: cert.notBefore,
        not_after: cert.notAfter,
        created_by: input.created_by,
    });
};

/** The public key from a PEM CSR, or why it can't be used. */
export const csr_public_key = async (pem: string) => {
    const r = await checkCsr(pem);
    if (!r.ok) return r;
    const alg = r.publicKey.algorithm as Algorithm & { name: string };
    if (alg.name === "Ed25519" || alg.name === "Ed448")
        return { ok: false as const, reason: "unsupported_key" as const };
    return r;
};

// ---- Signing ----------------------------------------------------------------------------------------

export type SignFormat = "detached" | "attached";

export const sign_document = async (
    cert: SigningCertificateRow,
    authority: SigningAuthorityRow,
    content: Uint8Array,
    format: SignFormat,
) => {
    const pem = cert.private_key ? decrypt(cert.private_key, CERT_KEY_PURPOSE) : null;
    if (!pem) throw new KeyUnavailableError("certificate key unavailable");
    const signer = await signerFromPem(cert.certificate, pem);
    const der = await createSignedData({
        signer,
        content,
        detached: format === "detached",
        includeCert: true,
        extraCerts: [new x509.X509Certificate(authority.certificate)],
        sid: "issuerSerial",
        signedAttrs: true,
    });
    return { der, sha256: sha256_hex(content) };
};

// ---- Verifying --------------------------------------------------------------------------------------

/** A signature file as DER: raw DER, or PEM ("PKCS7", "CMS"), or bare base64. */
export const signature_der = (file: Buffer): Buffer | null => {
    if (file[0] === 0x30) return file;
    const text = file.toString("latin1");
    for (const label of ["PKCS7", "CMS", "PKCS #7 SIGNED DATA"]) {
        const [der] = pemBlocks(text, label);
        if (der) return der;
    }
    const b64 = text.replace(/\s+/g, "");
    if (/^[A-Za-z0-9+/]+=*$/.test(b64)) {
        const der = Buffer.from(b64, "base64");
        if (der[0] === 0x30) return der;
    }
    return null;
};

const strip0 = (h: string) => h.toLowerCase().replace(/^0+(?=.)/, "");

const matches_sid = async (c: x509.X509Certificate, sid: SignerId) =>
    "subjectKeyIdentifier" in sid
        ? (await keyIdOf(c)) === sid.subjectKeyIdentifier
        : strip0(c.serialNumber) === strip0(sid.serial);

export type VerifyReport =
    | { ok: false; reason: "not_signed_data" | "needs_document" | "unreadable" }
    | {
          ok: true;
          /** Signature checks out against the signer certificate in the message. */
          valid: boolean;
          failure: string | null;
          signer_subject: string | null;
          signing_time: Date | null;
          document_sha256: string | null;
          detached: boolean;
          /** The signer certificate is one issued here. */
          ours: SigningCertificateRow | null;
          ours_status: CertificateStatus | null;
          /** Revoked before the signing time (or revoked, with no signing time). */
          revoked_at_signing: boolean;
          /** Was valid (notBefore..notAfter) at the signing time. */
          in_validity_at_signing: boolean | null;
          /** One of our CAs issued the signer certificate. */
          authority: SigningAuthorityRow | null;
          /** The attached content, to download (attached signatures). */
          content: Uint8Array | null;
      };

export const verify_document = async (sig_file: Buffer, document: Buffer | null): Promise<VerifyReport> => {
    const der = signature_der(sig_file);
    if (!der) return { ok: false, reason: "unreadable" };
    let info;
    try {
        info = inspectSignedData(der);
    } catch {
        return { ok: false, reason: "unreadable" };
    }
    if (!info) return { ok: false, reason: "not_signed_data" };
    if (info.detached && !document) return { ok: false, reason: "needs_document" };

    let signer_cert: x509.X509Certificate | undefined;
    const result = await verifySignedData(der, {
        detachedContent: info.detached ? new Uint8Array(document!) : undefined,
        resolveSigner: async (sid, embedded) => {
            for (const c of embedded) if (await matches_sid(c, sid)) return (signer_cert = c);
            return undefined;
        },
    });

    const content = info.detached ? document : info.content;
    const ours = signer_cert ? await certificate_by_fingerprint(sha256_hex(signer_cert.rawData)) : null;
    const signing_time = result.valid ? result.signingTime : info.signingTime;

    let authority: SigningAuthorityRow | null = null;
    if (signer_cert) {
        for (const a of await list_authorities()) {
            if (await issuedBy(signer_cert, new x509.X509Certificate(a.certificate))) {
                authority = a;
                break;
            }
        }
    }

    const when = signing_time ?? new Date();
    return {
        ok: true,
        valid: result.valid,
        failure: result.valid ? null : result.reason,
        signer_subject: signer_cert?.subject ?? null,
        signing_time,
        document_sha256: content ? sha256_hex(content) : null,
        detached: info.detached,
        ours,
        ours_status: ours ? certificate_status(ours) : null,
        revoked_at_signing: !!ours?.revoked_at && (!signing_time || ours.revoked_at <= signing_time),
        in_validity_at_signing: signer_cert ? signer_cert.notBefore <= when && when <= signer_cert.notAfter : null,
        authority,
        content: info.detached ? null : (info.content ?? null),
    };
};
