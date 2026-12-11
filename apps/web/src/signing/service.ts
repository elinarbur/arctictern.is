import { decrypt, encrypt } from "@/src/settings/secrets";
import { add_evidence_page, type EvidenceKind, type EvidenceText } from "@/src/signing/evidence";
import {
    format_kennitala,
    kennitala_from_identifier,
    OID_ORGANIZATION_IDENTIFIER,
    OID_SERIAL_NUMBER,
} from "@/src/signing/kennitala";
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
import { build_chain, external_trust } from "@/src/signing/trust";
import {
    checkCsr,
    createAuthority,
    createSignedData,
    dnEscape,
    generateKeyPair,
    inspectSignedData,
    issuedBy,
    issueDocumentSigningCertificate,
    keyIdOf,
    pemBlocks,
    privateKeyPem,
    signerFromPem,
    verifySignedData,
    x509,
    type KeyType,
    type SignerId,
} from "@arctictern/x509";
import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import { plainAddPlaceholder } from "@signpdf/placeholder-plain";
import signpdf from "@signpdf/signpdf";
import { Signer, SUBFILTER_ADOBE_PKCS7_DETACHED } from "@signpdf/utils";
import { createHash } from "crypto";
import { PDFDocument } from "pdf-lib";

/**
 * Document signing with CMS (RFC 5652) SignedData: a detached signature (.p7s) next to the document, or the
 * document wrapped in the signature (.p7m). Signer certificate and CA are embedded, so anyone can check it with
 *
 *   openssl cms -verify -binary -inform DER -in skjal.pdf.p7s -content skjal.pdf -CAfile ca.pem -out /dev/null
 *
 * The pdf format puts the signature in the PDF instead (adbe.pkcs7.detached), so PDF readers show it.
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

/** "CN=x, serialNumber=PNOIS-kt, OU=y, O=z, organizationIdentifier=NTRIS-kt, C=IS" from the parts that are set. */
export const build_dn = (p: {
    cn: string;
    ou?: string | null;
    o?: string | null;
    c?: string | null;
    person_id?: string | null;
    organization_id?: string | null;
}) =>
    [
        `CN=${dnEscape(p.cn)}`,
        p.person_id ? `${OID_SERIAL_NUMBER}=PNOIS-${p.person_id}` : null,
        p.ou ? `OU=${dnEscape(p.ou)}` : null,
        p.o ? `O=${dnEscape(p.o)}` : null,
        p.organization_id ? `${OID_ORGANIZATION_IDENTIFIER}=NTRIS-${p.organization_id}` : null,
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
    /** Kennitala, 10 digits: the signer's (PNOIS-) and the organisation's (NTRIS-). */
    person_id: string | null;
    organization_id: string | null;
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
    const subject = build_dn({
        cn: input.cn,
        ou: input.ou,
        o: input.o,
        c: input.c,
        person_id: input.person_id,
        organization_id: input.organization_id,
    });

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
        person_id: input.person_id,
        organization_id: input.organization_id,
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

/**
 * detached: a .p7s next to the document. attached: a .p7m with the document inside. pdf: the signature goes into
 * the PDF itself (adbe.pkcs7.detached, like pyHanko or Acrobat), so PDF readers show it.
 */
export type SignFormat = "detached" | "attached" | "pdf";

export class PdfUnsupportedError extends Error {}

/**
 * Whether this looks like a PDF: "%PDF-" in the first 1024 bytes (readers allow some junk before it). Not a
 * DER or PEM file, though: a .p7m wraps a whole PDF, so its header is in there too.
 */
export const is_pdf = (b: Uint8Array) => {
    if (b[0] === 0x30) return false;
    const head = Buffer.from(b.subarray(0, 1024));
    return !head.subarray(0, 11).equals(Buffer.from("-----BEGIN ")) && head.includes("%PDF-");
};

/** Room for the CMS in the PDF (bytes; hex doubles it). Two RSA-4096 certificates and a signature fit easily. */
const PDF_SIGNATURE_LENGTH = 16_384;

export type PdfDetails = { reason: string | null; location: string | null };

const signer_for = async (cert: SigningCertificateRow) => {
    const pem = cert.private_key ? decrypt(cert.private_key, CERT_KEY_PURPOSE) : null;
    if (!pem) throw new KeyUnavailableError("certificate key unavailable");
    return signerFromPem(cert.certificate, pem);
};

/**
 * Adds an empty signature field to the PDF. First as an incremental update (keeps earlier signatures valid);
 * if the plain parser can't read the file (compressed xref streams, for example), pdf-lib rewrites it instead.
 */
const add_placeholder = async (
    pdf: Buffer,
    opts: { name: string; email: string | null; details: PdfDetails; signingTime: Date },
) => {
    const common = {
        reason: opts.details.reason ?? "",
        contactInfo: opts.email ?? "",
        name: opts.name,
        location: opts.details.location ?? "",
        signingTime: opts.signingTime,
        signatureLength: PDF_SIGNATURE_LENGTH,
        subFilter: SUBFILTER_ADOBE_PKCS7_DETACHED,
        appName: "Arctic Tern Bakvinnsla",
    };
    try {
        return plainAddPlaceholder({ pdfBuffer: pdf, ...common });
    } catch {
        try {
            const doc = await PDFDocument.load(pdf, { updateMetadata: false });
            pdflibAddPlaceholder({ pdfDoc: doc, ...common });
            return Buffer.from(await doc.save({ useObjectStreams: false }));
        } catch (err) {
            throw new PdfUnsupportedError(String((err as Error)?.message ?? err));
        }
    }
};

/** What the evidence page needs from the request; the rest comes from the certificate and CA. */
export type EvidenceRequest = {
    kind: EvidenceKind;
    text: EvidenceText;
    locale: string;
    /** The signature log id, printed on the page. */
    reference: string;
    filename: string;
    by: string | null;
    ip: string | null;
    user_agent: string | null;
};

/** "ECDSA P-256", "RSA 2048": what kind of key a certificate has. */
const key_label = (cert: x509.X509Certificate) => {
    const a = cert.publicKey.algorithm as Algorithm & { namedCurve?: string; modulusLength?: number };
    return a.name === "ECDSA"
        ? `ECDSA ${a.namedCurve}`
        : a.name.startsWith("RSA")
          ? `RSA ${a.modulusLength ?? ""}`.trim()
          : a.name;
};

export const sign_document = async (
    cert: SigningCertificateRow,
    authority: SigningAuthorityRow,
    content: Uint8Array,
    format: SignFormat,
    details: PdfDetails = { reason: null, location: null },
    evidence: EvidenceRequest | null = null,
) => {
    const signer = await signer_for(cert);
    const ca_cert = new x509.X509Certificate(authority.certificate);
    const cms = (data: Uint8Array, detached: boolean, signingTime?: Date) =>
        createSignedData({
            signer,
            content: data,
            detached,
            includeCert: true,
            extraCerts: [ca_cert],
            sid: "issuerSerial",
            signedAttrs: true,
            signingTime,
        });
    const sha256 = sha256_hex(content);

    if (format !== "pdf") return { output: await cms(content, format === "detached"), sha256, evidence_kind: null };

    if (!is_pdf(content)) throw new PdfUnsupportedError("not a PDF");
    // The same time goes in the signature dictionary (/M), the CMS signingTime and the evidence page.
    const signingTime = new Date(Math.floor(Date.now() / 1000) * 1000);

    // Only on a PDF that isn't signed yet: adding a page rewrites the file, which would break earlier signatures.
    let pdf = Buffer.from(content);
    const evidence_kind = evidence && pdf_signatures(pdf).length === 0 ? evidence.kind : null;
    if (evidence && evidence_kind) {
        const ca_org_id = kennitala_from_identifier(dn_value(ca_cert.subject, OID_ORGANIZATION_IDENTIFIER), "NTRIS-");
        try {
            pdf = Buffer.from(
                await add_evidence_page(pdf, {
                    kind: evidence.kind,
                    text: evidence.text,
                    locale: evidence.locale,
                    reference: evidence.reference,
                    signing_time: signingTime,
                    document: { filename: evidence.filename, size: content.length, sha256 },
                    signer: {
                        cn: cert.common_name,
                        ou: cert.organizational_unit,
                        o: cert.organization,
                        c: dn_value(cert.subject, "C"),
                        email: cert.email,
                        person_id: cert.person_id ? format_kennitala(cert.person_id) : null,
                        organization_id: cert.organization_id ? format_kennitala(cert.organization_id) : null,
                    },
                    certificate: {
                        serial: cert.serial,
                        fingerprint: cert.fingerprint,
                        not_before: cert.not_before,
                        not_after: cert.not_after,
                        key: key_label(signer.cert),
                    },
                    authority: {
                        cn: dn_value(ca_cert.subject, "CN"),
                        ou: dn_value(ca_cert.subject, "OU"),
                        o: dn_value(ca_cert.subject, "O"),
                        c: dn_value(ca_cert.subject, "C"),
                        organization_id: ca_org_id ? format_kennitala(ca_org_id) : null,
                        key: key_label(ca_cert),
                        fingerprint: sha256_hex(ca_cert.rawData),
                        not_after: ca_cert.notAfter,
                    },
                    event: {
                        by: evidence.by,
                        ip: evidence.ip,
                        user_agent: evidence.user_agent,
                    },
                }),
            );
        } catch (err) {
            throw new PdfUnsupportedError(String((err as Error)?.message ?? err));
        }
    }

    const with_placeholder = await add_placeholder(pdf, {
        name: cert.common_name,
        email: cert.email,
        details,
        signingTime,
    });
    class CmsSigner extends Signer {
        async sign(bytes: Buffer) {
            return cms(new Uint8Array(bytes), true, signingTime);
        }
    }
    let output: Buffer;
    try {
        output = await signpdf.sign(with_placeholder, new CmsSigner(), signingTime);
    } catch (err) {
        throw new PdfUnsupportedError(String((err as Error)?.message ?? err));
    }
    return { output, sha256, evidence_kind };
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

/** One signature, checked. */
export type SignatureCheck = {
    /** Signature checks out against the signer certificate in the message. */
    valid: boolean;
    failure: string | null;
    signer_subject: string | null;
    signing_time: Date | null;
    /** The signer certificate is one issued here. */
    ours: SigningCertificateRow | null;
    ours_status: CertificateStatus | null;
    /** Revoked before the signing time (or revoked, with no signing time). */
    revoked_at_signing: boolean;
    /** Was valid (notBefore..notAfter) at the signing time. */
    in_validity_at_signing: boolean | null;
    /** One of our CAs issued the signer certificate. */
    authority: SigningAuthorityRow | null;
    /**
     * Not ours, but the signer certificate chains up to an external root we trust (src/signing/trust.ts).
     * `issuer` is the CN of the CA that issued the signer certificate, for example "Fullgilt audkenni 2021".
     */
    external: { anchor: string; operator: string; issuer: string } | null;
    /** PDF only: the signature covers the whole file (false: something was added after it, e.g. another signature). */
    covers_whole_file: boolean | null;
    /**
     * The signer certificate says it's an EU qualified certificate (QcCompliance in qcStatements, ETSI EN 319 412-5).
     * That's the certificate's own claim: not checked against the EU trusted lists here.
     */
    qualified: boolean | null;
};

const OID_QC_STATEMENTS = "1.3.6.1.5.5.7.1.3";
/** DER of OBJECT IDENTIFIER 0.4.0.1862.1.1 (id-etsi-qcs-QcCompliance). */
const QC_COMPLIANCE_DER = Buffer.from([0x06, 0x06, 0x04, 0x00, 0x8e, 0x46, 0x01, 0x01]);

export const claims_qualified = (cert: x509.X509Certificate) => {
    const ext = cert.getExtension(OID_QC_STATEMENTS);
    return !!ext && Buffer.from(ext.value).includes(QC_COMPLIANCE_DER);
};

export type VerifyReport =
    | { ok: false; reason: "not_signed_data" | "needs_document" | "unreadable" | "no_pdf_signatures" }
    | {
          ok: true;
          kind: "cms" | "pdf";
          signatures: SignatureCheck[];
          document_sha256: string | null;
          /** The attached content, to download (.p7m). */
          content: Uint8Array | null;
      };

/** Checks one CMS SignedData over `detached` (or its own content). */
const check_cms = async (der: Uint8Array, detached: Uint8Array | null): Promise<SignatureCheck> => {
    const info = inspectSignedData(der);
    let signer_cert: x509.X509Certificate | undefined;
    let embedded_certs: x509.X509Certificate[] = [];
    const result = await verifySignedData(der, {
        detachedContent: detached ?? undefined,
        resolveSigner: async (sid, embedded) => {
            embedded_certs = embedded;
            for (const c of embedded) if (await matches_sid(c, sid)) return (signer_cert = c);
            return undefined;
        },
    });
    const ours = signer_cert ? await certificate_by_fingerprint(sha256_hex(signer_cert.rawData)) : null;
    const signing_time = result.valid ? result.signingTime : (info?.signingTime ?? null);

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

    // Not one of ours: try the external roots (Íslandsrót). Only for a signature that checks out.
    let external: SignatureCheck["external"] = null;
    if (signer_cert && !authority && result.valid) {
        const trust = external_trust();
        const chain = await build_chain(signer_cert, [...embedded_certs, ...trust.intermediates], trust.roots, when);
        if (chain.ok) {
            const issuer = chain.chain[1];
            external = {
                anchor: chain.anchor.name,
                operator: chain.anchor.operator,
                issuer: dn_value(issuer.subject, "CN") ?? issuer.subject,
            };
        }
    }
    return {
        valid: result.valid,
        failure: result.valid ? null : result.reason,
        signer_subject: signer_cert?.subject ?? null,
        signing_time,
        ours,
        ours_status: ours ? certificate_status(ours) : null,
        revoked_at_signing: !!ours?.revoked_at && (!signing_time || ours.revoked_at <= signing_time),
        in_validity_at_signing: signer_cert ? signer_cert.notBefore <= when && when <= signer_cert.notAfter : null,
        authority,
        external,
        covers_whole_file: null,
        qualified: signer_cert ? claims_qualified(signer_cert) : null,
    };
};

/** Length of the DER element at the start of `b` (the /Contents hex is zero-padded after it). */
const der_length = (b: Buffer) => {
    if (b.length < 2 || b[0] !== 0x30) return -1;
    if (!(b[1] & 0x80)) return 2 + b[1];
    const n = b[1] & 0x7f;
    let len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + b[2 + i];
    return 2 + n + len;
};

/**
 * The signatures in a PDF, in file order: each /ByteRange [a b c d] gives the signed bytes (everything except the
 * gap between a+b and c), and the gap is the /Contents hex string holding the CMS.
 */
export const pdf_signatures = (pdf: Buffer) => {
    const text = pdf.toString("latin1");
    const found: { der: Buffer; signed: Buffer; covers_whole_file: boolean }[] = [];
    for (const m of text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)) {
        const [a, b, c, d] = m.slice(1, 5).map(Number);
        if (a !== 0 || a + b >= c || c + d > pdf.length) continue;
        const gap = /^\s*<([0-9a-fA-F\s]*)>\s*$/.exec(pdf.subarray(a + b, c).toString("latin1"));
        if (!gap) continue;
        const raw = Buffer.from(gap[1].replace(/\s+/g, ""), "hex");
        const len = der_length(raw);
        if (len <= 0 || len > raw.length) continue;
        found.push({
            der: raw.subarray(0, len),
            signed: Buffer.concat([pdf.subarray(a, a + b), pdf.subarray(c, c + d)]),
            covers_whole_file: c + d === pdf.length,
        });
    }
    return found;
};

export const verify_document = async (sig_file: Buffer, document: Buffer | null): Promise<VerifyReport> => {
    // A signed PDF carries its own signatures.
    const pdf = is_pdf(sig_file) ? sig_file : null;
    if (pdf) {
        const sigs = pdf_signatures(pdf);
        if (!sigs.length) return { ok: false, reason: "no_pdf_signatures" };
        const signatures: SignatureCheck[] = [];
        for (const s of sigs) {
            try {
                signatures.push({ ...(await check_cms(s.der, s.signed)), covers_whole_file: s.covers_whole_file });
            } catch {
                signatures.push({ ...EMPTY_CHECK, failure: "unreadable", covers_whole_file: s.covers_whole_file });
            }
        }
        return { ok: true, kind: "pdf", signatures, document_sha256: sha256_hex(pdf), content: null };
    }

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

    const check = await check_cms(der, info.detached ? new Uint8Array(document!) : null);
    const content = info.detached ? document : info.content;
    return {
        ok: true,
        kind: "cms",
        signatures: [check],
        document_sha256: content ? sha256_hex(content) : null,
        content: info.detached ? null : (info.content ?? null),
    };
};

const EMPTY_CHECK: SignatureCheck = {
    valid: false,
    failure: null,
    signer_subject: null,
    signing_time: null,
    ours: null,
    ours_status: null,
    revoked_at_signing: false,
    in_validity_at_signing: null,
    authority: null,
    external: null,
    covers_whole_file: null,
    qualified: null,
};
