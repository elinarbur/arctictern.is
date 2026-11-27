import type { StaffSession } from "@/src/portal/auth/mtls";
import { portal_component } from "@/src/portal/component";
import { describe_request, format_size } from "@/src/webhooks/describe";
import { COMMON_STATUSES, DEFAULT_RESPONSE, LIMITS, reason, validate_response } from "@/src/webhooks/response";
import {
    clear_requests,
    create_endpoint,
    delete_endpoint,
    get_endpoint,
    get_request,
    KEEP_REQUESTS,
    list_endpoints,
    list_requests,
    subscribe,
    update_endpoint,
    type EndpointRecord,
} from "@/src/webhooks/store";
import express, { NextFunction, Request, Response } from "express";

/**
 * The webhook explorer, a tool in the portal's Tools component (src/portal/tools.ts), at
 * /bakvinnsla/verkfaeri/vefkrokar. Create URLs, set what they answer with, turn them on and off, and watch
 * requests to them arrive live (server-sent events). The receiving side is src/webhooks/receiver.ts.
 */

export const component = portal_component("tools", "/verkfaeri", [{ key: "webhooks", path: "/vefkrokar" }], (t) => t.portal.tools.nav);
const page = component("webhooks");

const h =
    (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) =>
        fn(req, res, next).catch(next);

const router = express.Router();

router.use((req, res, next) => {
    res.locals.webhooks_base = `${res.locals.portal_root}/verkfaeri/vefkrokar`;
    res.locals.hook_url = (token: string) => `${res.locals.public_url}/hook/${token}`;
    res.locals.format_size = format_size;
    res.locals.status_reason = reason;
    next();
});

router.get(
    "/",
    page,
    h(async (req, res) => {
        res.render("portal/webhooks/index", { endpoints: await list_endpoints() });
    }),
);

router.post(
    "/",
    page,
    h(async (req, res) => {
        const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 100) : "";
        const endpoint = await create_endpoint(name || null);
        res.redirect(303, res.locals.url(`${res.locals.webhooks_base}/${endpoint.id}`));
    }),
);

/** The endpoint page; `form` re-shows a rejected response form with its errors (and keeps the panel open). */
const render_endpoint = async (res: Response, endpoint: EndpointRecord, form?: { values: Record<string, unknown>; errors: Record<string, string> }) => {
    const requests = (await list_requests(endpoint.id)).map(describe_request);
    res.render("portal/webhooks/endpoint", {
        endpoint,
        requests,
        keep: KEEP_REQUESTS,
        common_statuses: COMMON_STATUSES,
        limits: LIMITS,
        is_default: JSON.stringify(endpoint.response) === JSON.stringify(DEFAULT_RESPONSE),
        form: form ?? null,
        query: res.req.query,
    });
};

const load = async (req: Request, res: Response, next: NextFunction) => {
    const endpoint = await get_endpoint(String(req.params.id));
    if (!endpoint) next();
    return endpoint;
};

router.get(
    "/:id",
    page,
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (endpoint) await render_endpoint(res, endpoint);
    }),
);

const list = (v: unknown) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => String(x));

/** Save the custom response. */
router.post(
    "/:id/svar",
    page,
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (!endpoint) return;

        const input = {
            status: String(req.body?.status ?? ""),
            names: list(req.body?.header_name).slice(0, 50),
            values: list(req.body?.header_value).slice(0, 50),
            body: String(req.body?.body ?? "").slice(0, LIMITS.body * 2),
            delay_ms: String(req.body?.delay_ms ?? ""),
        };
        const result = validate_response(input);
        if (!result.ok) {
            const e = res.locals.t.portal.webhooks.response.errors;
            const errors = Object.fromEntries(Object.entries(result.errors).map(([k, v]) => [k, e[v]]));
            return render_endpoint(res, endpoint, { values: input, errors });
        }

        await update_endpoint(endpoint.id, { response: result.config });
        res.redirect(303, res.locals.url(`${res.locals.webhooks_base}/${endpoint.id}?vistad=1`));
    }),
);

router.post(
    "/:id/svar/endurstilla",
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (!endpoint) return;
        await update_endpoint(endpoint.id, { response: { ...DEFAULT_RESPONSE } });
        res.redirect(303, res.locals.url(`${res.locals.webhooks_base}/${endpoint.id}`));
    }),
);

/** Turn the URL on or off. Requests and settings stay either way. */
router.post(
    "/:id/virkni",
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (!endpoint) return;
        await update_endpoint(endpoint.id, { enabled: req.body?.enabled === "1" });
        res.redirect(303, res.locals.url(`${res.locals.webhooks_base}/${endpoint.id}`));
    }),
);

/**
 * Live feed of new requests as server-sent events. Each "request" event carries the request's row, rendered
 * with the viewer's own locals (language etc.), ready to insert at the top of the list. The stream ends when
 * the viewer's session does, so it can't outlive a sign-out by more than a reconnect.
 */
router.get(
    "/:id/straumur",
    page,
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (!endpoint) return;

        res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            // Ask proxies (nginx-style) not to buffer the stream.
            "X-Accel-Buffering": "no",
        });
        res.write("retry: 3000\n\n");

        const locals = { ...res.locals };
        const unsubscribe = subscribe(endpoint.id, (record) => {
            req.app.render("portal/webhooks/request", { ...locals, r: describe_request(record) }, (err, html) => {
                if (err) return console.error("[webhooks] rendering a live row failed:", err);
                const data = html.split("\n").map((line) => `data: ${line}`).join("\n");
                res.write(`event: request\nid: ${record.id}\n${data}\n\n`);
            });
        });

        // A comment every 25 s keeps proxies and the browser from timing out an idle stream.
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        const session: StaffSession | undefined = res.locals.session;
        const expiry = setTimeout(() => res.end(), Math.max(0, (session?.expires_at.getTime() ?? Date.now()) - Date.now()));

        req.on("close", () => {
            unsubscribe();
            clearInterval(ping);
            clearTimeout(expiry);
        });
    }),
);

/** The body exactly as received, as a download. */
router.get(
    "/:id/beidnir/:rid/meginmal",
    h(async (req, res, next) => {
        const r = await get_request(String(req.params.id), String(req.params.rid));
        if (!r) return next();
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="request-${r.id.slice(0, 8)}.bin"`);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.end(r.body);
    }),
);

router.post(
    "/:id/hreinsa",
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (!endpoint) return;
        await clear_requests(endpoint.id);
        res.redirect(303, res.locals.url(`${res.locals.webhooks_base}/${endpoint.id}`));
    }),
);

router.post(
    "/:id/eyda",
    h(async (req, res, next) => {
        const endpoint = await load(req, res, next);
        if (!endpoint) return;
        await delete_endpoint(endpoint.id);
        res.redirect(303, res.locals.url(res.locals.webhooks_base));
    }),
);

export const webhooks_router = router;
