import { demo_mode } from "@/src/payments/store";
import { db, is_id, new_id } from "@arctictern/db";

/**
 * Document signing: CAs, the signing certificates they issue, and a log of what was signed. Postgres via Prisma,
 * or in memory in demo mode (lost on restart, like the rest of the sample data).
 *
 * Private keys are PKCS#8 PEM encrypted with SETTINGS_ENCRYPTION_KEY (src/settings/secrets.ts), with the purposes
 * below. A null key means it's held elsewhere: the CA can't issue here, or the certificate can't sign here.
 */

export const CA_KEY_PURPOSE = "signing_authorities.private_key";
export const CERT_KEY_PURPOSE = "signing_certificates.private_key";

export type SigningAuthorityRow = {
    id: string;
    name: string;
    certificate: string;
    private_key: string | null;
    key_type: string;
    key_id: string;
    not_after: Date;
    created_at: Date;
    created_by: string | null;
};

export type SigningCertificateRow = {
    id: string;
    authority_id: string;
    subject: string;
    common_name: string;
    organization: string | null;
    organizational_unit: string | null;
    email: string | null;
    person_id: string | null;
    organization_id: string | null;
    certificate: string;
    private_key: string | null;
    key_type: string | null;
    serial: string;
    fingerprint: string;
    key_id: string;
    not_before: Date;
    not_after: Date;
    revoked_at: Date | null;
    created_at: Date;
    created_by: string | null;
};

export type DocumentSignatureRow = {
    id: string;
    certificate_id: string;
    filename: string;
    size: number;
    sha256: string;
    signed_sha256: string | null;
    format: string;
    signed_at: Date;
    signed_by: string | null;
    ip: string | null;
    user_agent: string | null;
    /** "signature", "seal" or null (see EvidenceKind). */
    evidence_kind: string | null;
};

export type CertificateStatus = "active" | "revoked" | "expired";

export const certificate_status = (
    c: Pick<SigningCertificateRow, "revoked_at" | "not_after">,
    now = new Date(),
): CertificateStatus => (c.revoked_at ? "revoked" : c.not_after <= now ? "expired" : "active");

/** Can sign a document here right now. */
export const can_sign = (c: SigningCertificateRow) => !!c.private_key && certificate_status(c) === "active";

/** Can issue certificates here right now. */
export const can_issue = (a: SigningAuthorityRow) => !!a.private_key && a.not_after > new Date();

const demo = {
    authorities: [] as SigningAuthorityRow[],
    certificates: [] as SigningCertificateRow[],
    signatures: [] as DocumentSignatureRow[],
};

const newest = <T extends { created_at: Date }>(a: T, b: T) => +b.created_at - +a.created_at;

// ---- Authorities ------------------------------------------------------------------------------------

export const list_authorities = async (): Promise<SigningAuthorityRow[]> => {
    if (demo_mode()) return [...demo.authorities].sort(newest);
    return db().signingAuthority.findMany({ orderBy: { created_at: "desc" } });
};

export const get_authority = async (id: string): Promise<SigningAuthorityRow | null> => {
    if (!is_id(id, "signing_authority")) return null;
    if (demo_mode()) return demo.authorities.find((a) => a.id === id) ?? null;
    return db().signingAuthority.findUnique({ where: { id } });
};

export const create_authority = async (
    row: Omit<SigningAuthorityRow, "id" | "created_at">,
): Promise<SigningAuthorityRow> => {
    const data = { id: new_id("signing_authority"), ...row };
    if (demo_mode()) {
        const created = { ...data, created_at: new Date() };
        demo.authorities.push(created);
        return created;
    }
    return db().signingAuthority.create({ data });
};

// ---- Certificates -----------------------------------------------------------------------------------

export const list_certificates = async (authority_id?: string): Promise<SigningCertificateRow[]> => {
    if (demo_mode())
        return demo.certificates.filter((c) => !authority_id || c.authority_id === authority_id).sort(newest);
    return db().signingCertificate.findMany({
        where: authority_id ? { authority_id } : {},
        orderBy: { created_at: "desc" },
    });
};

export const get_certificate = async (id: string): Promise<SigningCertificateRow | null> => {
    if (!is_id(id, "signing_certificate")) return null;
    if (demo_mode()) return demo.certificates.find((c) => c.id === id) ?? null;
    return db().signingCertificate.findUnique({ where: { id } });
};

export const certificate_by_fingerprint = async (fingerprint: string): Promise<SigningCertificateRow | null> => {
    if (demo_mode()) return demo.certificates.find((c) => c.fingerprint === fingerprint) ?? null;
    return db().signingCertificate.findUnique({ where: { fingerprint } });
};

export const create_certificate = async (
    row: Omit<SigningCertificateRow, "id" | "created_at" | "revoked_at">,
): Promise<SigningCertificateRow> => {
    const data = { id: new_id("signing_certificate"), ...row };
    if (demo_mode()) {
        const created = { ...data, revoked_at: null, created_at: new Date() };
        demo.certificates.push(created);
        return created;
    }
    return db().signingCertificate.create({ data });
};

export const revoke_certificate = async (id: string) => {
    const at = new Date();
    if (demo_mode()) {
        const c = demo.certificates.find((c) => c.id === id);
        if (c && !c.revoked_at) c.revoked_at = at;
        return;
    }
    await db().signingCertificate.updateMany({ where: { id, revoked_at: null }, data: { revoked_at: at } });
};

// ---- Signature log ----------------------------------------------------------------------------------

/** `id` can be made beforehand (new_signature_id), when the signature needs to refer to its own log entry. */
export const new_signature_id = () => new_id("document_signature");

export const log_signature = async (row: Omit<DocumentSignatureRow, "id" | "signed_at"> & { id?: string }) => {
    const data = { ...row, id: row.id ?? new_signature_id() };
    if (demo_mode()) {
        demo.signatures.push({ ...data, signed_at: new Date() });
        return;
    }
    await db().documentSignature.create({ data });
};

export const list_signatures = async (certificate_id?: string, take = 50): Promise<DocumentSignatureRow[]> => {
    if (demo_mode())
        return demo.signatures
            .filter((s) => !certificate_id || s.certificate_id === certificate_id)
            .sort((a, b) => +b.signed_at - +a.signed_at)
            .slice(0, take);
    return db().documentSignature.findMany({
        where: certificate_id ? { certificate_id } : {},
        orderBy: { signed_at: "desc" },
        take,
    });
};

/** The log entry whose signed output has this SHA-256: the file is exactly as it was signed here. */
export const signature_by_signed_sha256 = async (sha256: string): Promise<DocumentSignatureRow | null> => {
    if (demo_mode()) return demo.signatures.find((s) => s.signed_sha256 === sha256) ?? null;
    return db().documentSignature.findFirst({ where: { signed_sha256: sha256 } });
};
