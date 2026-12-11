import { TRUSTED_INTERMEDIATES, TRUSTED_ROOTS, type PinnedCertificate } from "@/src/signing/trust-anchors";
import { issuedBy, x509 } from "@arctictern/x509";
import { createHash } from "crypto";

/**
 * External trust anchors for the verifier: certificate authorities that are not ours (src/signing/store.ts holds
 * ours), but whose certificates the verification page accepts. Today that is Íslandsrót, the Icelandic root,
 * through Auðkenni's intermediates.
 *
 * Our own CAs issue end certificates directly, so for them one `issuedBy` check is enough. Íslandsrót has an
 * intermediate between the root and the end certificate, so here the verifier builds the chain:
 *
 *   signer certificate → intermediate(s) → pinned root
 *
 * The intermediates come from the signature (most signers embed them) or from the bundled copies. A chain is
 * accepted only if each link is signed by the next, the certificate right under the root is one of the pinned
 * intermediates, each issuer is a CA that may sign certificates, the path length limits hold, and each
 * certificate was valid at the given time.
 *
 * Not checked here: revocation (CRL/OCSP) and certificate policies. The page says so.
 */

export type TrustAnchor = {
    /** Name shown on the page, for example "Íslandsrót 2021". */
    name: string;
    /** Who runs the issuing CA, for example "Auðkenni". */
    operator: string;
    certificate: x509.X509Certificate;
};

export type ChainResult =
    | {
          ok: true;
          anchor: TrustAnchor;
          /** The pinned intermediate the chain goes through (right under the root). */
          via: TrustAnchor;
          /** Signer first, root last. */
          chain: x509.X509Certificate[];
      }
    | {
          ok: false;
          reason: "no_path" | "not_pinned" | "not_valid_at_time" | "not_a_ca" | "path_length" | "key_usage";
      };

const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const MAX_DEPTH = 6;

const sha256_hex = (der: ArrayBuffer) => createHash("sha256").update(Buffer.from(der)).digest("hex");

/** Loads pinned certificates and refuses to start if a PEM does not match its pinned fingerprint. */
export const load_pinned = (pinned: readonly PinnedCertificate[]): TrustAnchor[] =>
    pinned.map((p) => {
        const certificate = new x509.X509Certificate(p.pem);
        const actual = sha256_hex(certificate.rawData);
        if (actual !== p.sha256.toLowerCase()) {
            throw new Error(`[trust] ${p.name}: SHA-256 is ${actual}, pinned ${p.sha256}`);
        }
        return { name: p.name, operator: p.operator, certificate };
    });

const valid_at = (c: x509.X509Certificate, when: Date) => c.notBefore <= when && when <= c.notAfter;

/** basicConstraints of a certificate: whether it is a CA, and its path length limit. */
const ca_constraints = (c: x509.X509Certificate) => {
    const bc = c.getExtension(x509.BasicConstraintsExtension);
    return { ca: !!bc?.ca, path_length: bc?.pathLength };
};

/** keyUsage allows signing certificates (or there is no keyUsage, which means "any"). */
const may_sign_certificates = (c: x509.X509Certificate) => {
    const ku = c.getExtension(x509.KeyUsagesExtension);
    return !ku || (ku.usages & x509.KeyUsageFlags.keyCertSign) !== 0;
};

/** keyUsage allows signing documents: digitalSignature or nonRepudiation (or there is no keyUsage). */
const may_sign_documents = (c: x509.X509Certificate) => {
    const ku = c.getExtension(x509.KeyUsagesExtension);
    return !ku || (ku.usages & (x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.nonRepudiation)) !== 0;
};

const same_cert = (a: x509.X509Certificate, b: x509.X509Certificate) =>
    Buffer.from(a.rawData).equals(Buffer.from(b.rawData));

/**
 * Builds a chain from `signer` to one of `anchors`, through `pool` (embedded and bundled intermediates). The
 * certificate right under the root must be one of `pinned`. Checks every certificate in the chain at `when` (the
 * signing time, or now).
 */
export const build_chain = async (
    signer: x509.X509Certificate,
    pool: x509.X509Certificate[],
    anchors: TrustAnchor[],
    pinned: TrustAnchor[],
    when: Date,
): Promise<ChainResult> => {
    if (!anchors.length) return { ok: false, reason: "no_path" };
    if (!may_sign_documents(signer)) return { ok: false, reason: "key_usage" };

    // The anchors are not intermediates: never use them as one, and never use a pool copy of an anchor.
    const intermediates = pool.filter((p) => !anchors.some((a) => same_cert(a.certificate, p)));
    // The first problem met on a path that otherwise links up, to tell "no path" apart from "a path, but bad".
    let problem: Exclude<ChainResult, { ok: true }>["reason"] | null = null;

    const walk = async (chain: x509.X509Certificate[]): Promise<ChainResult | null> => {
        const current = chain[chain.length - 1];

        for (const anchor of anchors) {
            const root = anchor.certificate;
            if (root.subject !== current.issuer || !(await issuedBy(current, root))) continue;
            const full = [...chain, root];
            const under_root = chain[chain.length - 1];
            const via = chain.length > 1 ? pinned.find((p) => same_cert(p.certificate, under_root)) : undefined;
            const bad = via ? check_path(full, when) : "not_pinned";
            if (!bad) return { ok: true, anchor, via: via!, chain: full };
            problem ??= bad;
        }

        if (chain.length >= MAX_DEPTH) return null;
        for (const next of intermediates) {
            if (chain.some((c) => same_cert(c, next))) continue;
            if (next.subject !== current.issuer || !(await issuedBy(current, next))) continue;
            const found = await walk([...chain, next]);
            if (found) return found;
        }
        return null;
    };

    return (await walk([signer])) ?? { ok: false, reason: problem ?? "no_path" };
};

/** Checks a linked chain (signer first, root last). Returns the first problem, or null. */
const check_path = (chain: x509.X509Certificate[], when: Date): Exclude<ChainResult, { ok: true }>["reason"] | null => {
    if (!chain.every((c) => valid_at(c, when))) return "not_valid_at_time";
    // Every issuer (index 1 and up) must be a CA that may sign certificates. A root without basicConstraints
    // (old v1 roots) is still accepted, since it is pinned.
    for (let i = 1; i < chain.length; i++) {
        const c = chain[i];
        const is_root = i === chain.length - 1;
        const { ca, path_length } = ca_constraints(c);
        const has_bc = !!c.getExtension(OID_BASIC_CONSTRAINTS);
        if (!ca && !(is_root && !has_bc)) return "not_a_ca";
        if (!may_sign_certificates(c)) return "not_a_ca";
        // pathLength: how many intermediates may sit below this CA (not counting the end certificate).
        const below = i - 1;
        if (path_length !== undefined && below > path_length) return "path_length";
    }
    return null;
};

/** The external roots and pinned intermediates, loaded (and fingerprint-checked) once. */
let loaded: { roots: TrustAnchor[]; intermediates: TrustAnchor[] } | null = null;
export const external_trust = () =>
    (loaded ??= { roots: load_pinned(TRUSTED_ROOTS), intermediates: load_pinned(TRUSTED_INTERMEDIATES) });
