import { decode_certificate, oid_name, type DecodedCertificate } from "@/src/portal/auth/x509-decode";
import { parseAttributeCertificate, pemBlocks, verifyAttributeCertificate, x509, type ParsedAttributeCertificate } from "@arctictern/x509";
import { createHash, X509Certificate } from "crypto";

/**
 * What the certificate viewer on API key and CA pages shows (views/portal/api/viewer.ejs): the certification path,
 * leaf first, each with a status, and the details of each. Like Stillingar → Aðgangur → Skilríki, but for the
 * certificates our API CAs issue, including attribute certificates (which aren't X.509 certificates, but close).
 */

export type ViewerStatus = "ok" | "expired" | "not_yet_valid" | "bad_signature" | "unknown_issuer" | "revoked";

/** "This is one of ours": shown in the path and above the details (Verkfærakassi → Skilríki). */
export type ViewerNote = { label: string; name: string; href: string | null; status: string | null; warn: boolean };

type Common = { key: string; title: string; status: ViewerStatus; download: string | null; note?: ViewerNote };
export type ViewerX509 = Common & { kind: "x509"; cert: DecodedCertificate };
export type ViewerAc = Common & {
    kind: "ac";
    ac: ParsedAttributeCertificate & { signature_name: string; thumbprint_sha1: string; thumbprint_sha256: string; issuer_cn: string };
};
type Row = [string, string, boolean?];
/** Anything else, as prepared rows (CSRs, CMS messages). */
export type ViewerRows = Common & {
    kind: "rows";
    type_label: string;
    rows: Row[];
    extensions: { oid: string; name: string; critical: boolean; lines: string[] }[];
    tail: Row[];
    summary: { issued_to: string; issued_by: string; valid: [Date, Date] | null; purposes: string[] };
};
export type ViewerItem = ViewerX509 | ViewerAc | ViewerRows;

const cn_of = (dn: string) => /(?:^|,\s*)CN=((?:\\.|[^,])+)/.exec(dn)?.[1]?.replace(/\\(.)/g, "$1") ?? dn;
const dates_status = (from: Date, to: Date, now: number): ViewerStatus | null =>
    now < from.getTime() ? "not_yet_valid" : now >= to.getTime() ? "expired" : null;

/** X.509 certificates, leaf first, each checked against the next (the last against itself, if self-signed). */
export const x509_path = (ders: Buffer[], downloads: (string | null)[] = [], now = Date.now()): ViewerX509[] => {
    const certs = ders.map((d) => new X509Certificate(d));
    return certs.map((x, i) => {
        const cert = decode_certificate(x.raw);
        const issuer = certs[i + 1] ?? (cert.self_signed ? x : null);
        const status =
            dates_status(cert.not_before, cert.not_after, now) ??
            (!issuer ? "unknown_issuer" : x.checkIssued(issuer) && x.verify(issuer.publicKey) ? "ok" : "bad_signature");
        return { kind: "x509", key: cert.thumbprint_sha256, title: cert.common_name, status, download: downloads[i] ?? null, cert };
    });
};

/** An attribute certificate, checked against the CA certificate that should have signed it. */
export const ac_item = async (der: Uint8Array, issuer_pem: string | null, download: string | null, now = Date.now()): Promise<ViewerAc> => {
    const ac = parseAttributeCertificate(der);
    const signed = issuer_pem ? await verifyAttributeCertificate(der, new x509.X509Certificate(issuer_pem)).catch(() => false) : null;
    const status = dates_status(ac.notBefore, ac.notAfter, now) ?? (signed === null ? "unknown_issuer" : signed ? "ok" : "bad_signature");
    const thumb = (alg: string) => createHash(alg).update(der).digest("hex");
    return {
        kind: "ac",
        key: thumb("sha256"),
        title: cn_of(ac.holders[0] ?? ""),
        status,
        download,
        ac: {
            ...ac,
            signature_name: oid_name(ac.signatureAlgorithm),
            thumbprint_sha1: thumb("sha1"),
            thumbprint_sha256: thumb("sha256"),
            issuer_cn: cn_of(ac.issuer[0] ?? ""),
        },
    };
};

/** Splits a stored PEM bundle (a CA's chain) into DER. */
export const ders = (pem: string | null | undefined) => (pem ? pemBlocks(pem) : []);

/** The item the page asked for (?skilriki=<sha256>), else the first. */
export const pick = (items: ViewerItem[], wanted: unknown) => {
    const key = typeof wanted === "string" ? wanted.toLowerCase().replace(/:/g, "") : "";
    const i = items.findIndex((x) => x.key === key);
    return i < 0 ? 0 : i;
};
