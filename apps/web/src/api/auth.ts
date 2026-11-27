import { decodeCert, issuedBy, parseAttributeCertificate, readTlv, verifyAttributeCertificate, verifySignedData, x509, type SignerId } from "@arctictern/x509";
import { api_audience, sha256_hex } from "@/src/api/issue";
import { authority_by_key_id, find_credential, get_authority, is_revoked, mark_used, type CredentialRow } from "@/src/api/store";
import { timingSafeEqual } from "crypto";
import type { Request } from "express";
import type { TLSSocket } from "tls";

/**
 * Who is calling the API. Three ways in, all backed by a row in api_credentials (no row, revoked or expired:
 * no access) and all issued by one of our API CAs:
 *
 *   mtls     A client certificate presented in the TLS handshake: on the app's own HTTPS port in development, or
 *            through Caddy (mtls.arctictern.is), which passes it on with API_PROXY_SECRET:
 *
 *              mtls.arctictern.is {
 *                  tls { client_auth { mode require_and_verify
 *                                      trust_pool file /etc/caddy/api-ca.crt } }   # Bakvinnsla → Stillingar → API
 *                  reverse_proxy app:3000 {
 *                      header_up X-Client-Cert {http.request.tls.client.certificate_der_base64}
 *                      header_up X-Api-Proxy-Secret {env.API_PROXY_SECRET}
 *                  }
 *              }
 *            (and the public site strips both headers: header_up -X-Client-Cert, header_up -X-Api-Proxy-Secret)
 *
 *   signed   "Authorization: x509 <CMS SignedData>": the request signed with a client certificate's key. The
 *            signed content is the canonical request (see `canonical_request`), usually detached; the signer is
 *            found by its subject key identifier or issuer + serial; signingTime must be within 5 minutes, and a
 *            signature is accepted only once.
 *
 *   bearer   "Authorization: x509 <attribute certificate>": a token we issued. Its signature, dates and audience
 *            are checked, and its fingerprint must match an active credential.
 *
 * The x509 strings are x509url encoded (compact base64url, see @arctictern/x509).
 */

export type Principal = {
    credential_id: string;
    name: string;
    via: "mtls" | "signed" | "bearer";
    holder: string;
    roles: string[];
    groups: string[];
    audience: string[];
    serial: string;
    expires: Date;
};

export type AuthResult = { ok: true; principal: Principal } | { ok: false; reason: string };

const CLOCK_SKEW_MS = 5 * 60_000;
const fail = (reason: string): AuthResult => ({ ok: false, reason });

/**
 * The string a signed request signs. Method, path with query exactly as sent, host, and the body's SHA-256:
 *
 *   x509-request/1
 *   POST
 *   /api/things?x=1
 *   mtls.arctictern.is
 *   <sha256 of the body, hex; of "" when there's none>
 */
export const canonical_request = (method: string, path: string, host: string, body: Uint8Array) =>
    ["x509-request/1", method.toUpperCase(), path, host.toLowerCase(), sha256_hex(body)].join("\n");

/** Checks shared by every method: the row is active, in date, and issued by one of our CAs. */
const check_row = async (row: CredentialRow | null, now: Date): Promise<string | null> => {
    if (!row) return "unknown_credential";
    if (is_revoked(row, now)) return "revoked";
    if (now < row.not_before || now > row.not_after) return "expired";
    if (!(await get_authority(row.authority_id))?.certificate) return "unknown_authority";
    return null;
};

const principal = (row: CredentialRow, via: Principal["via"], roles = row.roles, groups = row.groups): Principal => ({
    credential_id: row.id,
    name: row.name,
    via,
    holder: row.holder_dn,
    roles,
    groups,
    audience: row.audience,
    serial: row.serial,
    expires: row.not_after,
});

// ---- mTLS -----------------------------------------------------------------------------------------

const same = (a: string, b: string) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
};

/** The client certificate this request came with, if any: from our own TLS socket, or from the proxy header. */
const presented_certificate = (req: Request): Uint8Array | null => {
    const socket = req.socket as TLSSocket;
    if (socket.encrypted) {
        const raw = socket.getPeerCertificate?.()?.raw;
        if (raw?.length) return new Uint8Array(raw);
    }
    const secret = process.env.API_PROXY_SECRET ?? "";
    const header = req.get(process.env.API_CLIENT_CERT_HEADER ?? "x-client-cert");
    const given = req.get("x-api-proxy-secret");
    if (secret.length >= 32 && header && given && same(given, secret)) {
        try {
            const b64 = decodeURIComponent(header).replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
            return new Uint8Array(Buffer.from(b64, "base64"));
        } catch {
            return null;
        }
    }
    return null;
};

const authenticate_mtls = async (der: Uint8Array, now: Date): Promise<AuthResult> => {
    const row = await find_credential({ fingerprint: sha256_hex(der) });
    const problem = await check_row(row, now);
    if (problem) return fail(problem);
    if (row!.kind !== "CLIENT_CERTIFICATE" || !row!.allow_mtls) return fail("mtls_not_allowed");
    // The row says it's ours; check the signature too, so a copied row can't stand in for a real issuance.
    const authority = await get_authority(row!.authority_id);
    if (!(await issuedBy(new x509.X509Certificate(Buffer.from(der)), new x509.X509Certificate(authority!.certificate!)))) return fail("not_issued_by_us");
    return { ok: true, principal: principal(row!, "mtls") };
};

// ---- Authorization: x509 … ---------------------------------------------------------------------------

/** Signatures seen in the last 10 minutes: a signed request can't be replayed. */
const seen = new Map<string, number>();
const remember_signature = (fingerprint: string, now: number) => {
    for (const [k, t] of seen) if (t < now - 2 * CLOCK_SKEW_MS) seen.delete(k);
    if (seen.has(fingerprint)) return false;
    seen.set(fingerprint, now);
    return true;
};

const authenticate_signed = async (der: Uint8Array, req: Request, body: Uint8Array, now: Date): Promise<AuthResult> => {
    const content = canonical_request(req.method, req.originalUrl, req.get("host") ?? "", body);
    let row: CredentialRow | null = null;
    const result = await verifySignedData(der, {
        detachedContent: Buffer.from(content),
        resolveSigner: async (sid: SignerId) => {
            row = await find_credential("subjectKeyIdentifier" in sid ? { key_id: sid.subjectKeyIdentifier } : { serial: sid.serial });
            return row?.kind === "CLIENT_CERTIFICATE" && row.certificate ? new x509.X509Certificate(row.certificate) : undefined;
        },
    });
    if (!result.valid) return fail(`signature_${result.reason}`);
    // A signature over embedded content still has to be about this request.
    if (Buffer.from(result.content).toString("utf8") !== content) return fail("signature_wrong_request");
    if (!result.signingTime) return fail("signature_no_time");
    if (Math.abs(result.signingTime.getTime() - now.getTime()) > CLOCK_SKEW_MS) return fail("signature_time");
    const problem = await check_row(row, now);
    if (problem) return fail(problem);
    if (!row!.allow_signed) return fail("signed_not_allowed");
    if (!remember_signature(sha256_hex(der), now.getTime())) return fail("signature_replayed");
    return { ok: true, principal: principal(row!, "signed") };
};

const authenticate_bearer = async (der: Uint8Array, now: Date): Promise<AuthResult> => {
    let parsed: ReturnType<typeof parseAttributeCertificate>;
    try {
        parsed = parseAttributeCertificate(der);
    } catch {
        return fail("unreadable_token");
    }
    if (parsed.unknownCritical.length) return fail("unknown_critical_extension");
    const authority = parsed.authorityKeyId ? await authority_by_key_id(parsed.authorityKeyId) : null;
    if (!authority) return fail("unknown_authority");
    if (!(await verifyAttributeCertificate(der, new x509.X509Certificate(authority.certificate!)))) return fail("bad_signature");
    if (now < parsed.notBefore || now > parsed.notAfter) return fail("expired");
    if (!parsed.targets.includes(api_audience())) return fail("wrong_audience");
    const row = await find_credential({ fingerprint: sha256_hex(der) });
    const problem = await check_row(row, now);
    if (problem) return fail(problem);
    if (row!.kind !== "ATTRIBUTE_CERTIFICATE" || row!.serial !== parsed.serial) return fail("unknown_credential");
    // Roles and groups as signed in the token itself.
    return { ok: true, principal: principal(row!, "bearer", parsed.roles, parsed.groups) };
};

/** ContentInfo starts with an OBJECT IDENTIFIER; an attribute certificate with a SEQUENCE (its acinfo). */
const is_cms = (der: Uint8Array) => {
    const outer = readTlv(der);
    return der[outer.contentStart] === 0x06;
};

/** Authenticates an API request: the Authorization header if there is one, otherwise the TLS client certificate. */
export const authenticate = async (req: Request, body: Uint8Array): Promise<AuthResult> => {
    const now = new Date();
    let result: AuthResult;
    const header = req.get("authorization");
    if (header) {
        const m = /^x509\s+([A-Za-z0-9_-]+)\s*$/i.exec(header);
        if (!m) return fail("unsupported_authorization");
        let der: Uint8Array;
        try {
            der = new Uint8Array(decodeCert(m[1]));
        } catch {
            return fail("unreadable_token");
        }
        try {
            result = is_cms(der) ? await authenticate_signed(der, req, body, now) : await authenticate_bearer(der, now);
        } catch {
            result = fail("unreadable_token");
        }
    } else {
        const cert = presented_certificate(req);
        if (!cert) return fail("no_credentials");
        try {
            result = await authenticate_mtls(cert, now);
        } catch {
            result = fail("unreadable_certificate");
        }
    }
    if (result.ok) {
        const row = await find_credential({ serial: result.principal.serial });
        if (row) await mark_used(row, result.principal.via).catch(() => {});
    }
    return result;
};
