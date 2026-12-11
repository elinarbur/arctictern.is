/**
 * Pinned certificates for src/signing/trust.ts. Each PEM is checked against its SHA-256 fingerprint when the
 * verifier first loads them, so a changed file can't add trust by mistake.
 *
 * Source: Auðkenni's document archive (https://www.audkenni.is/upplysingar/skjalasafn/rotarskilriki and
 * .../milliskilriki). To add or replace a certificate, check its fingerprint against a second source first.
 */

export type PinnedCertificate = {
    name: string;
    operator: string;
    /** SHA-256 over the DER, lower-case hex. */
    sha256: string;
    pem: string;
};

/** Roots: a chain must end at one of these. */
export const TRUSTED_ROOTS: readonly PinnedCertificate[] = [];

/** Intermediates under those roots, for signatures that don't embed them. Trusted only through a root. */
export const TRUSTED_INTERMEDIATES: readonly PinnedCertificate[] = [];
