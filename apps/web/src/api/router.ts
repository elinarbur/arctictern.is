import { authenticate, type Principal } from "@/src/api/auth";
import { checkCsr, renew_client_certificate, renewal_opens } from "@/src/api/issue";
import { get_credential } from "@/src/api/store";
import { status_api } from "@/src/api/status";
import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { rate_limit_store } from "@/src/kv";

/**
 * The API, at /api (served at arctictern.is/api for "Authorization: x509 …" and at mtls.arctictern.is/api for
 * client certificates; same app either way). JSON in and out. Every route needs an authenticated caller.
 *
 *   GET  /api/whoami                who you are: credential, holder, roles, groups, audience, how you
 *                                   authenticated, and (client certificates) when it may renew itself
 *   POST /api/credentials/renew     a client certificate renewing itself: send a CSR for a new key (PEM, as
 *                                   the body or {"csr": "…"}), authenticated with the current certificate
 *                                   (mTLS or a signed request). Answers with the new certificate and the CA
 *                                   chain; the old certificate stops working an hour later.
 *   …    /api/status/…                 the status page (Upplýsingaborð): see src/api/status.ts
 */

const router = express.Router();

router.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: "draft-6", legacyHeaders: false, store: rate_limit_store("api"), passOnStoreError: true }));
// The raw body: signed requests sign its hash, so it has to be exactly as sent. Parsed per route as needed.
router.use(express.raw({ type: () => true, limit: "1mb" }));

router.use(async (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    const body = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array(0);
    try {
        const result = await authenticate(req, body);
        if (!result.ok) {
            res.setHeader("WWW-Authenticate", 'x509 realm="arctictern"');
            return res.status(401).json({ error: "unauthorized", reason: result.reason });
        }
        res.locals.principal = result.principal;
        next();
    } catch (err) {
        next(err);
    }
});

/** Requires one of `roles` (for routes that need more than being a known caller). */
export const require_role =
    (...roles: string[]) =>
    (req: Request, res: Response, next: NextFunction) => {
        const p: Principal = res.locals.principal;
        if (roles.some((r) => p.roles.includes(r))) return next();
        res.status(403).json({ error: "forbidden", needs: roles });
    };

router.get("/whoami", async (req, res) => {
    const p: Principal = res.locals.principal;
    const row = await get_credential(p.credential_id);
    res.json({
        credential: { id: p.credential_id, name: p.name, serial: p.serial, expires: p.expires.toISOString() },
        authenticated_via: p.via,
        holder: p.holder,
        roles: p.roles,
        groups: p.groups,
        audience: p.audience,
        renewal:
            row?.kind === "CLIENT_CERTIFICATE"
                ? { allowed: row.allow_renew, opens: row.allow_renew ? renewal_opens(row).toISOString() : null, renewed: !!row.revoked_at }
                : null,
    });
});

router.post("/credentials/renew", async (req, res) => {
    const p: Principal = res.locals.principal;
    // A bearer token proves nothing about a key, and could renew itself forever if stolen.
    if (p.via === "bearer") return res.status(403).json({ error: "forbidden", reason: "bearer_cannot_renew" });
    const row = await get_credential(p.credential_id);
    if (!row) return res.status(401).json({ error: "unauthorized" });

    const text = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    let pem = text;
    if (/^\s*\{/.test(text)) {
        try {
            pem = String(JSON.parse(text).csr ?? "");
        } catch {
            return res.status(400).json({ error: "bad_request", reason: "invalid_json" });
        }
    }
    const csr = await checkCsr(pem);
    if (!csr.ok) return res.status(400).json({ error: "bad_request", reason: `csr_${csr.reason}` });

    const result = await renew_client_certificate(row, csr.publicKey);
    if (!result.ok) {
        const status = result.error === "not_renewable" ? 403 : result.error === "same_key" ? 400 : 409;
        return res.status(status).json({ error: "cannot_renew", reason: result.error, ...(result.opens ? { opens: result.opens.toISOString() } : {}) });
    }
    const c = result.issued.credential;
    res.status(201).json({
        credential: { id: c.id, name: c.name, serial: c.serial, not_before: c.not_before.toISOString(), expires: c.not_after.toISOString() },
        certificate: result.issued.certificate_pem,
        chain: result.chain_pem,
        previous: { id: row.id, revoked_at: result.old_revoked_at.toISOString() },
        renewal: { opens: renewal_opens(c).toISOString() },
    });
});

router.use("/status", status_api);

router.use((req, res) => res.status(404).json({ error: "not_found" }));

router.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number })?.status;
    if (status === 413) return res.status(413).json({ error: "too_large" });
    console.error("[api]", err);
    res.status(500).json({ error: "internal" });
});

export const api_router = router;
