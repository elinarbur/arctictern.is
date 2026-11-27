import { build_headers, has_body } from "@/src/webhooks/response";
import { get_endpoint_by_token, record_request } from "@/src/webhooks/store";
import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";

/**
 * The public side of the webhook explorer: /hook/<token>[/anything][?query], any method.
 *
 * Mounted in server.ts *before* the site's body parsers, so the body is stored exactly as sent. Headers come
 * from rawHeaders, so their order, casing and duplicates are kept too.
 *
 * Answers with the endpoint's configured response (status, headers, body, optional delay; see response.ts for
 * what is always added or refused). CORS preflights get a plain 204 so browser tests work whatever is
 * configured. A turned-off endpoint answers 410 and records nothing.
 */

const MAX_BODY = "2mb";

const plain = (res: Response, status: number, text: string) => {
    res.status(status).setHeader("Cache-Control", "no-store");
    res.type("text/plain").send(text);
};

const router = express.Router();

router.use(
    rateLimit({
        windowMs: 60 * 1000,
        limit: 300,
        standardHeaders: "draft-6",
        legacyHeaders: false,
        ipv6Subnet: 56,
    }),
    express.raw({ type: () => true, limit: MAX_BODY }),
    async (req: Request, res: Response, next: NextFunction) => {
        try {
            const token = /^\/([A-Za-z0-9]{24})(?:\/|$)/.exec(req.path)?.[1];
            const endpoint = token ? await get_endpoint_by_token(token) : null;
            if (!endpoint) return plain(res, 404, "Not found\n");
            if (!endpoint.enabled) return plain(res, 410, "This webhook is turned off\n");

            const preflight = req.method === "OPTIONS" && !!req.get("access-control-request-method");
            const config = preflight ? { status: 204, headers: [], body: "", delay_ms: 0 } : endpoint.response;

            const headers: [string, string][] = [];
            for (let i = 0; i < req.rawHeaders.length; i += 2) headers.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);

            // Recorded (and shown live) before the optional delay, so you can watch a slow response being held.
            const saved = await record_request(endpoint.id, {
                method: req.method,
                url: req.originalUrl,
                http_version: req.httpVersion,
                headers,
                body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
                ip: req.ip ?? null,
                response_status: config.status,
            });

            if (config.delay_ms) await new Promise((resolve) => setTimeout(resolve, config.delay_ms));
            if (res.writableEnded || req.socket.destroyed) return;

            res.status(config.status);
            for (const h of build_headers(config, { id: saved.id, method: req.method, acrh: req.get("access-control-request-headers") ?? null })) {
                res.setHeader(h.name, h.values.length === 1 ? h.values[0] : h.values);
            }
            res.end(has_body(config.status, req.method) ? config.body : undefined);
        } catch (err) {
            next(err);
        }
    },
);

/** Bodies over the limit: say so in plain text instead of the site's error page. */
router.use((err: { type?: string }, req: Request, res: Response, next: NextFunction) => {
    if (err?.type === "entity.too.large") return plain(res, 413, `Payload too large (max ${MAX_BODY})\n`);
    next(err);
});

export const hook_receiver = router;
