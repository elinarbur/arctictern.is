import "@/src/env";
import { invoice_payments } from "@/src/billing/checkout";
import { with_locale } from "@/src/i18n";
import { checkout_router } from "@/src/payments/checkout";
import { payment_links } from "@/src/payments/links";
import { portal_router } from "@/src/portal";
import { signing_public_router, signing_redirect, VERIFY_PATH } from "@/src/signing/public";
import { init_portal_auth } from "@/src/portal/auth/mtls";
import { services_router } from "@/src/routers/services";
import { user_sites_router } from "@/src/routers/user-sites";
import { web_services_router } from "@/src/routers/web-services";
import { hook_receiver } from "@/src/webhooks/receiver";
import { api_router } from "@/src/api/router";
import { status_banner, status_page } from "@/src/status/public";
import { access_gate } from "@/src/access/gate";
import { kv_connect, rate_limit_store } from "@/src/kv";
import { OPENPGP_BROWSER_FILE } from "@/src/links/pgp";
import { secret_public_router } from "@/src/links/secret-public";
import { upload_public_router } from "@/src/links/upload-public";
import { randomUUID } from "crypto";
import express, { Request, Response } from "express";
import { statSync } from "fs";
import https from "https";
import rateLimit from "express-rate-limit";

const app = express();
const port = process.env.PORT || 3000;

/** Cache-buster for the stylesheet URL: changes whenever tw.min.css is rebuilt (deploy or dev watcher). */
const css_version = () => {
    try {
        return Math.floor(statSync("static/css/tw.min.css").mtimeMs).toString(36);
    } catch {
        return "0";
    }
};

app.set("view engine", "ejs");

app.disable("x-powered-by");
app.set("trust proxy", 1);

// Redis (src/kv.ts): shared counters, rate limits and locks. Connects in the background; memory until then.
kv_connect();

// Aðgangsstýring: basic auth on public routes by rule (src/access/gate.ts). First, so it covers static files too.
app.use(access_gate);

app.use((req, res, next) => {
    res.locals._version = process.env.SOURCE_COMMIT;
    res.locals._generated = new Date().toISOString();
    res.locals._client_ip = req.ip;
    res.locals._pathname = req.path;
    res.locals.css_version = css_version();

    next();
});

// Webhook explorer's public URLs: before the body parsers, so bodies are recorded exactly as sent.
app.use("/hook", hook_receiver);
// The API (src/api/): also before the body parsers, since signed requests sign the raw body.
app.use("/api", api_router);

/** For views/partials/doc-info.ejs: the rate limit that applied to this request. */
const ratelimit_locals = (req: Request, res: Response, next: () => void) => {
    // @ts-expect-error
    res.locals._ratelimit = req.rateLimit;
    next();
};

// Upload and secret links (src/links/): also before the body parsers, the bodies are files and secrets.
const links_limit = [
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 2000, standardHeaders: "draft-6", legacyHeaders: false, ipv6Subnet: 56, store: rate_limit_store("links"), passOnStoreError: true }),
    ratelimit_locals,
];
app.use("/en/senda", links_limit, with_locale("en"), upload_public_router);
app.use("/senda", links_limit, with_locale("is"), upload_public_router);
app.use("/secret", links_limit, with_locale("en"), secret_public_router);
// The old English address. The browser keeps the key after the "#" when it follows the redirect.
app.get("/en/leyndarmal/:token", links_limit, (req: Request, res: Response) => res.redirect(301, `/secret/${encodeURIComponent(String(req.params.token))}`));
app.use("/en/leyndarmal", links_limit, with_locale("en"), secret_public_router);
app.use("/leyndarmal", links_limit, with_locale("is"), secret_public_router);

app.use(express.json());
app.use(express.urlencoded());
app.use(
    rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 900,
        standardHeaders: "draft-6",
        legacyHeaders: false,
        ipv6Subnet: 56,
        store: rate_limit_store("site"),
        passOnStoreError: true,
    }),
);
app.use(ratelimit_locals);
app.use("/", express.static("webroot"));
// openpgp.js for the browser (upload and secret links encrypt before sending), straight from node_modules.
app.get("/public/static/vendor/openpgp.min.mjs", (req, res) => res.sendFile(OPENPGP_BROWSER_FILE, { maxAge: "7d", dotfiles: "allow", headers: { "Content-Type": "text/javascript" } }));
app.use("/public/static", express.static("static"));
app.get("/health", (_req, res) => {
    return res.status(200).send("OK");
});

// All localized pages live on this router; it's mounted once per locale below.
const pages = express.Router();
pages.use(status_banner); // the incident/maintenance banner at the top of public pages (src/status/public.ts)
pages.use("/vefthjonustur", web_services_router);
pages.use("/thjonusta", services_router);
pages.use(user_sites_router); // /~<user>/... (not linked from nav)
pages.use("/greida/reikningur/:id", checkout_router(invoice_payments)); // pay an issued invoice by card (before /greida/:id)
pages.use("/greida/:id", checkout_router(payment_links)); // pay by link (not linked from nav)
pages.use("/bakvinnsla", portal_router); // staff portal (not linked from nav; mTLS + sign-in, see src/portal/auth/mtls.ts)
// Rafræn undirritun: the public verification page, and the short address on the evidence page (src/signing/public.ts).
pages.use(VERIFY_PATH, signing_public_router);
pages.get("/stadfesta-undirritun", signing_redirect);

pages.get("/", (req: Request, res: Response) => {
    return res.render("content/home");
});

pages.get("/um-okkur", (req: Request, res: Response) => {
    return res.render("content/about");
});

pages.get("/hafa-samband", (req: Request, res: Response) => {
    return res.render("content/contact");
});

// Upplýsingaborð: systems, incidents and maintenance, managed in Bakvinnsla and over the API (src/status/).
pages.get("/bilanir", status_page);

pages.get("/skjol/almennir-skilmalar", (req: Request, res: Response) => {
    return res.render("content/document", { doc: "terms" });
});

pages.get("/skjol/personuverndarstefna", (req: Request, res: Response) => {
    return res.render("content/document", { doc: "privacy" });
});

app.use("/en", with_locale("en"), pages);
app.use("/", with_locale("is"), pages);

app.use((req: Request, res: Response) => {
    res.render("404", { pathname: req.path, requestId: randomUUID().replace(/-/g, "") }, (err, html) => {
        if (err) {
            return res.status(500);
        }

        return res.status(404).setHeader("Content-Type", "application/xml").send(html);
    });
});

// Express 5 hands listen errors (e.g. EADDRINUSE) to this callback instead of throwing; don't run half-started.
app.listen(port, (err?: Error) => {
    if (err) {
        console.error(`Could not listen on port ${port}:`, err.message);
        process.exit(1);
    }

    console.log("Version:");
    console.log(process.env.SOURCE_COMMIT);

    console.log(`Server running at http://0.0.0.0:${port}`);
});

// The staff portal's mTLS port: same app, but over HTTPS asking for a client certificate (src/portal/auth/mtls.ts).
init_portal_auth()
    .then((portal) => {
        if (!portal) return;
        https
            .createServer(portal.options, app)
            .on("error", (err) => console.error(`[portal] could not listen on port ${portal.port}, portal is off:`, err.message))
            .listen(portal.port);
    })
    .catch((err) => console.error("[portal] failed to start, portal is off:", err));
