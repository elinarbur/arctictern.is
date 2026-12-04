import { deploy_env } from "@/src/portal/auth/deploy-env";
import { createHash, createHmac, randomBytes, timingSafeEqual, X509Certificate } from "crypto";
import type { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { rate_limit_store } from "@/src/kv";
import { readFileSync } from "fs";
import type { TLSSocket } from "tls";

/**
 * Staff portal authentication: mutual TLS plus an explicit session.
 *
 * A valid staff certificate alone gets you to a "sign in" page; signing in starts a session (a signed cookie
 * bound to that certificate), and "sign out" ends it. Without that step, signing out would mean nothing, as
 * the browser keeps presenting the certificate.
 *
 * Two ways to terminate the TLS (PORTAL_MTLS_MODE):
 *
 *   direct (default)  The app opens its own HTTPS port (PORTAL_HTTPS_PORT, default 3443) that asks for a
 *                     client certificate. Used for local development.
 *
 *   proxy             Caddy terminates TLS, requires the client certificate, and passes it on in a header.
 *                     The app verifies it again against the CA, and only believes the header on requests that
 *                     also carry PORTAL_PROXY_SECRET, which only the portal's Caddy site adds. That secret is
 *                     what stops someone sending their own certificate header through the public site (which
 *                     Caddy would otherwise forward as-is; certificates are public, so anyone can have a copy).
 *
 *                     bakvinnsla.arctictern.is {
 *                         tls {
 *                             client_auth {
 *                                 mode require_and_verify
 *                                 trust_pool file /etc/caddy/portal-ca.crt
 *                             }
 *                         }
 *                         reverse_proxy app:3000 {
 *                             header_up X-Client-Cert {http.request.tls.client.certificate_der_base64}
 *                             header_up X-Portal-Proxy-Secret {env.PORTAL_PROXY_SECRET}
 *                         }
 *                     }
 *
 *                     arctictern.is {
 *                         reverse_proxy app:3000 {
 *                             header_up -X-Client-Cert
 *                             header_up -X-Portal-Proxy-Secret
 *                         }
 *                     }
 *
 * Where the CA comes from: PORTAL_CLIENT_CA_FILE if set (any environment), otherwise the development CA
 * (src/portal/auth/dev-ca.ts) in development/staging. In production without PORTAL_CLIENT_CA_FILE the portal
 * is off (404); the development CA is never loaded there.
 *
 * Sessions are signed with PORTAL_SESSION_SECRET (required in production; development keeps one in the CA dir).
 *
 * Outside production, PORTAL_DEV_PASSWORD (12+ characters) lets anyone without a certificate sign in with a
 * shared password, for trying the layout on a phone or a staging deployment. If mTLS isn't configured as well
 * (no PORTAL_MTLS_MODE / PORTAL_CLIENT_CA_FILE), the password is the only way in: no CA is created and no HTTPS
 * port is opened, and the back office is served on the normal port. It is ignored in production, rate-limited,
 * and changing it ends every password session.
 */

export type StaffIdentity = {
    kind: "certificate" | "password";
    name: string;
    email: string | null;
    fingerprint: string;
    valid_to: Date;
    /** The presented certificate first, then its issuers as far as the portal's CA file goes (DER). Empty for password. */
    chain: Buffer[];
};

export type StaffSession = { signed_in_at: Date; expires_at: Date; mode: "direct" | "proxy" | "password" };

type PortalAuth = { ca_source: string; ca_bundle: X509Certificate[]; session_secret: string; password: string | null } & (
    | { mode: "direct"; https_port: number }
    | { mode: "proxy"; ca: X509Certificate; cert_header: string; proxy_secret: string }
    | { mode: "password_only" }
);

/** Every certificate in a PEM file (a CA file may be a bundle: issuing CA, intermediates, root). */
const pem_bundle = (pem: string) =>
    (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((p) => new X509Certificate(p));

/** Leaf first, then each issuer found in the CA bundle, stopping at a self-signed root. For display. */
const build_chain = (leaf: X509Certificate, bundle: X509Certificate[]) => {
    const chain = [leaf];
    for (let cur = leaf; chain.length < 8 && !cur.checkIssued(cur); ) {
        const issuer = bundle.find((c) => cur.checkIssued(c) && cur.verify(c.publicKey));
        if (!issuer || chain.some((c) => c.fingerprint256 === issuer.fingerprint256)) break;
        chain.push(issuer);
        cur = issuer;
    }
    return chain.map((c) => c.raw);
};

let state: PortalAuth | null = null;

export const portal_auth_enabled = () => state !== null;

const CLIENT_AUTH_EKU = "1.3.6.1.5.5.7.3.2";

const off = (reason: string) => {
    console.log(`[portal] off: ${reason}`);
    return null;
};

/**
 * Call once at startup. In direct mode, returns the HTTPS server options for the portal port; otherwise null
 * (proxy mode needs no listener of its own, and a disabled portal needs nothing).
 */
export const init_portal_auth = async () => {
    const env = deploy_env();
    const mode = process.env.PORTAL_MTLS_MODE ?? "direct";
    if (mode !== "direct" && mode !== "proxy") return off(`PORTAL_MTLS_MODE must be direct or proxy (got "${mode}")`);

    const { PORTAL_CLIENT_CA_FILE: ca_file, PORTAL_TLS_CERT_FILE: cert_file, PORTAL_TLS_KEY_FILE: key_file } = process.env;
    let session_secret = process.env.PORTAL_SESSION_SECRET ?? "";

    // Shared-password sign-in for trying the layout from a device without a certificate. Never in production.
    let password: string | null = null;
    const dev_password = process.env.PORTAL_DEV_PASSWORD ?? "";
    if (dev_password && env === "production") {
        console.warn("[portal] PORTAL_DEV_PASSWORD is ignored in production");
    } else if (dev_password && dev_password.length < 12) {
        console.warn("[portal] PORTAL_DEV_PASSWORD must be at least 12 characters; password sign-in is off");
    } else if (dev_password) {
        password = dev_password;
    }

    // Password and no mTLS configuration: the password alone opens the back office. No CA, no extra port,
    // nothing written to disk (without PORTAL_SESSION_SECRET, sessions last until the next restart).
    if (password && !process.env.PORTAL_MTLS_MODE && !ca_file) {
        if (session_secret && session_secret.length < 32) return off("PORTAL_SESSION_SECRET must be at least 32 characters");
        state = {
            mode: "password_only",
            ca_source: "none",
            ca_bundle: [],
            session_secret: session_secret || randomBytes(32).toString("hex"),
            password,
        };
        console.log(`[portal] password sign-in only (${env}, no mTLS): /bakvinnsla on the normal port`);
        return null;
    }

    // Loaded only outside production, so production never even imports the development CA code.
    const dev = env !== "production" ? await import("@/src/portal/auth/dev-ca") : null;
    const dev_ca = dev && (!ca_file || (mode === "direct" && (!cert_file || !key_file))) ? dev.ensure_dev_ca() : null;
    if (dev) session_secret ||= dev.dev_session_secret();

    const ca_pem = ca_file ? readFileSync(ca_file, "utf8") : dev_ca?.ca_cert_pem;
    if (!ca_pem) return off("no PORTAL_CLIENT_CA_FILE configured");
    const ca_source = ca_file ? "configured CA" : "development CA";

    if (session_secret.length < 32) return off("PORTAL_SESSION_SECRET must be at least 32 characters");
    if (password) console.log(`[portal] password sign-in is ON (${env}) alongside mTLS`);

    if (mode === "proxy") {
        const proxy_secret = process.env.PORTAL_PROXY_SECRET ?? "";
        if (proxy_secret.length < 32) return off("proxy mode needs PORTAL_PROXY_SECRET (at least 32 characters)");

        state = {
            mode,
            ca_source,
            ca_bundle: pem_bundle(ca_pem),
            // Staff certificates must be issued by the first certificate in the file (the issuing CA).
            ca: new X509Certificate(ca_pem),
            cert_header: (process.env.PORTAL_CLIENT_CERT_HEADER ?? "x-client-cert").toLowerCase(),
            proxy_secret,
            session_secret,
            password,
        };
        console.log(`[portal] mTLS via proxy (${ca_source}, ${env})`);
        return null;
    }

    const cert = cert_file ? readFileSync(cert_file, "utf8") : dev_ca?.server_cert_pem;
    const key = key_file ? readFileSync(key_file, "utf8") : dev_ca?.server_key_pem;
    if (!cert || !key) return off("direct mode needs PORTAL_TLS_CERT_FILE and PORTAL_TLS_KEY_FILE");

    const https_port = Number(process.env.PORTAL_HTTPS_PORT ?? 3443);
    state = { mode, ca_source, ca_bundle: pem_bundle(ca_pem), https_port, session_secret, password };
    console.log(`[portal] mTLS direct (${ca_source}, ${env}) on https://localhost:${https_port}/bakvinnsla`);
    return { port: https_port, options: { ca: ca_pem, cert, key, requestCert: true, rejectUnauthorized: false } };
};

// ---- Who is this? --------------------------------------------------------------------------------

const same = (a: string, b: string) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
};

/** Direct mode: Node has already verified the chain against the CA during the handshake. */
const identify_direct = (req: Request, s: PortalAuth): StaffIdentity | null => {
    const socket = req.socket as TLSSocket;
    if (!socket.encrypted || !socket.authorized) return null;

    const cert = socket.getPeerCertificate();
    if (!cert?.fingerprint256 || !cert.raw) return null;

    const name = (Array.isArray(cert.subject?.CN) ? cert.subject.CN[0] : cert.subject?.CN) ?? "?";
    const email = /email:([^,\s]+)/.exec(cert.subjectaltname ?? "")?.[1] ?? null;
    return {
        kind: "certificate",
        name,
        email,
        fingerprint: cert.fingerprint256,
        valid_to: new Date(cert.valid_to),
        chain: build_chain(new X509Certificate(cert.raw), s.ca_bundle),
    };
};

/** Proxy mode: trust the header only with the proxy secret, then verify the certificate ourselves anyway. */
const identify_proxy = (req: Request, s: Extract<PortalAuth, { mode: "proxy" }>): StaffIdentity | null => {
    const secret = req.get("x-portal-proxy-secret");
    const header = req.get(s.cert_header);
    if (!secret || !header || !same(secret, s.proxy_secret)) return null;

    let cert: X509Certificate;
    try {
        // Caddy sends base64 DER; also accept a (URL-encoded) PEM in case another proxy is put in front.
        const b64 = decodeURIComponent(header).replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
        cert = new X509Certificate(Buffer.from(b64, "base64"));
    } catch {
        return null;
    }

    const now = Date.now();
    const valid =
        cert.checkIssued(s.ca) &&
        cert.verify(s.ca.publicKey) &&
        new Date(cert.validFrom).getTime() <= now &&
        now < new Date(cert.validTo).getTime() &&
        (cert.keyUsage ?? []).includes(CLIENT_AUTH_EKU);
    if (!valid) return null;

    const name = /^CN=(.*)$/m.exec(cert.subject)?.[1] ?? "?";
    const email = /email:([^,\s]+)/.exec(cert.subjectAltName ?? "")?.[1] ?? null;
    return {
        kind: "certificate",
        name,
        email,
        fingerprint: cert.fingerprint256,
        valid_to: new Date(cert.validTo),
        chain: build_chain(cert, s.ca_bundle),
    };
};

/** The staff member presenting a valid portal certificate on this request, if any. */
export const identify = (req: Request): StaffIdentity | null =>
    !state || state.mode === "password_only"
        ? null
        : state.mode === "proxy"
          ? identify_proxy(req, state)
          : identify_direct(req, state);

// ---- Session cookie ------------------------------------------------------------------------------

const SESSION_HOURS = 12;

/**
 * Over HTTPS (directly or via the proxy, so req.secure): "__Host-" prefixed and Secure, which browsers only
 * accept over HTTPS, for Path=/ and without a Domain, so subdomains can't set it. Over plain HTTP (only possible
 * for password sign-in outside production, e.g. a phone on the LAN) a Secure cookie would be dropped, so there
 * it's a plain cookie.
 */
const cookie_for = (req: Request) =>
    req.secure ? { name: "__Host-at_portal", flags: "Path=/; Secure; HttpOnly; SameSite=Lax" } : { name: "at_portal", flags: "Path=/; HttpOnly; SameSite=Lax" };

const sign = (data: string) => createHmac("sha256", state!.session_secret).update(data).digest("base64url");

const read_cookie = (req: Request, name: string) => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
        const [k, ...v] = part.trim().split("=");
        if (k === name) return decodeURIComponent(v.join("="));
    }
    return null;
};

/** The session, if the cookie is valid and belongs to the certificate presented on this request. */
const read_session = (req: Request, identity: StaffIdentity): StaffSession | null => {
    const raw = read_cookie(req, cookie_for(req).name);
    if (!raw) return null;

    const [data, mac] = raw.split(".");
    if (!data || !mac || !same(sign(data), mac)) return null;

    try {
        const s = JSON.parse(Buffer.from(data, "base64url").toString()) as { fp: string; iat?: number; exp: number };
        if (s.fp !== identity.fingerprint || s.exp <= Date.now()) return null;
        return {
            signed_in_at: new Date(s.iat ?? s.exp - SESSION_HOURS * 3600_000),
            expires_at: new Date(s.exp),
            mode: identity.kind === "password" || state!.mode === "password_only" ? "password" : state!.mode,
        };
    } catch {
        return null;
    }
};

const start_session = (req: Request, res: Response, identity: StaffIdentity) => {
    const iat = Date.now();
    const exp = Math.min(iat + SESSION_HOURS * 3600_000, identity.valid_to.getTime());
    const data = Buffer.from(JSON.stringify({ fp: identity.fingerprint, iat, exp })).toString("base64url");
    const { name, flags } = cookie_for(req);
    res.setHeader("Set-Cookie", `${name}=${data}.${sign(data)}; ${flags}; Max-Age=${Math.floor((exp - Date.now()) / 1000)}`);
};

const end_session = (req: Request, res: Response) => {
    const { name, flags } = cookie_for(req);
    res.setHeader("Set-Cookie", `${name}=; ${flags}; Max-Age=0`);
};

// ---- Middleware --------------------------------------------------------------------------------

/** Only allow relative portal paths as post-sign-in destinations. */
const safe_next = (value: unknown, fallback: string) =>
    typeof value === "string" && /^\/(en\/)?bakvinnsla(\/|$)/.test(value) && !value.startsWith("//") ? value : fallback;

// ---- Password sign-in (PORTAL_DEV_PASSWORD, never in production) --------------------------------------

/** Everyone signed in with the password shares this identity; it changes (ending their sessions) with the password. */
const password_identity = (s: PortalAuth): StaffIdentity => ({
    kind: "password",
    name: "",
    email: null,
    fingerprint: "password:" + createHmac("sha256", s.session_secret).update(s.password ?? "").digest("hex"),
    valid_to: new Date(8.64e15),
    chain: [],
});

/** Constant-time comparison of the given password against the configured one (hashing first evens out lengths). */
const password_matches = (given: unknown, expected: string) =>
    typeof given === "string" &&
    timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());

const password_limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    store: rate_limit_store("portal_sign_in"),
    passOnStoreError: true,
    standardHeaders: "draft-6",
    legacyHeaders: false,
    ipv6Subnet: 56,
    handler: (req, res) =>
        res.status(429).render("portal/auth", { state: "password", error: "too_many", next: "", signed_out: false }),
});

const password_flow = (
    req: Request,
    res: Response,
    next: NextFunction,
    s: PortalAuth,
    paths: { sign_in: string; sign_out: string },
    home: string,
) => {
    const identity = password_identity(s);

    if (req.method === "POST" && req.path === paths.sign_in) {
        return password_limiter(req, res, () => {
            if (!password_matches(req.body?.password, s.password!)) {
                return res.render("portal/auth", {
                    state: "password",
                    error: "wrong",
                    next: safe_next(req.body?.next, home),
                    signed_out: false,
                });
            }
            start_session(req, res, identity);
            return res.redirect(303, safe_next(req.body?.next, home));
        });
    }

    if (req.method === "POST" && req.path === paths.sign_out) {
        end_session(req, res);
        return res.redirect(303, `${home}?utskrad=1`);
    }

    const session = read_session(req, identity);
    if (!session) {
        if (req.method !== "GET") return res.status(403).send("Forbidden");
        return res.render("portal/auth", {
            state: "password",
            error: null,
            next: req.originalUrl.replace(/[?&]utskrad=1/, ""),
            signed_out: req.query.utskrad === "1",
        });
    }

    res.locals.staff = identity;
    res.locals.session = session;
    next();
};

/**
 * Mount first on the portal router. Off -> skip the portal entirely (404). No certificate -> the password page
 * if PORTAL_DEV_PASSWORD is on, otherwise 404 in production and behind the proxy (the portal isn't there for
 * them), or in direct-mode development a page explaining how to get in. Certificate but no session -> sign-in
 * page. Also handles the sign-in / sign-out posts.
 */
export const portal_auth = (paths: { sign_in: string; sign_out: string; home: string }) => async (
    req: Request,
    res: Response,
    next: NextFunction,
) => {
    if (!state) return next("router");

    const identity = identify(req);
    const home = res.locals.url(paths.home);

    if (!identity) {
        // Password sign-in (never set in production, checked again anyway); the session cookie adapts to HTTP/HTTPS.
        if (state.password && deploy_env() !== "production") {
            return password_flow(req, res, next, state, paths, home);
        }
        if (deploy_env() === "production" || state.mode !== "direct") return next("router");
        const https_url = `https://${req.hostname}:${state.https_port}${req.originalUrl}`;
        return res
            .status(403)
            .render("portal/auth", { state: "no_certificate", https_url, dev: state.ca_source === "development CA" });
    }

    if (req.method === "POST" && req.path === paths.sign_in) {
        start_session(req, res, identity);
        return res.redirect(303, safe_next(req.body?.next, home));
    }

    if (req.method === "POST" && req.path === paths.sign_out) {
        end_session(req, res);
        return res.redirect(303, `${home}?utskrad=1`);
    }

    const session = read_session(req, identity);
    if (!session) {
        if (req.method !== "GET") return res.status(403).send("Forbidden");
        return res.render("portal/auth", {
            state: "sign_in",
            identity,
            next: req.originalUrl.replace(/[?&]utskrad=1/, ""),
            signed_out: req.query.utskrad === "1",
        });
    }

    res.locals.staff = identity;
    res.locals.session = session;
    next();
};

/** The configured CA bundle, so the account page can say which chain certificates the portal trusts. */
export const trusted_fingerprints = () => new Set(state?.ca_bundle.map((c) => c.fingerprint256) ?? []);
