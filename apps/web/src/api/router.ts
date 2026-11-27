import { authenticate, type Principal } from "@/src/api/auth";
import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";

/**
 * The API, at /api (served at arctictern.is/api for "Authorization: x509 …" and at mtls.arctictern.is/api for
 * client certificates; same app either way). JSON in and out. Every route needs an authenticated caller.
 *
 *   GET /api/whoami   who you are: credential, holder, roles, groups, audience, how you authenticated
 */

const router = express.Router();

router.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: "draft-6", legacyHeaders: false }));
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

router.get("/whoami", (req, res) => {
    const p: Principal = res.locals.principal;
    res.json({
        credential: { id: p.credential_id, name: p.name, serial: p.serial, expires: p.expires.toISOString() },
        authenticated_via: p.via,
        holder: p.holder,
        roles: p.roles,
        groups: p.groups,
        audience: p.audience,
    });
});

router.use((req, res) => res.status(404).json({ error: "not_found" }));

router.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number })?.status;
    if (status === 413) return res.status(413).json({ error: "too_large" });
    console.error("[api]", err);
    res.status(500).json({ error: "internal" });
});

export const api_router = router;
