import { candidates, is_exempt, normalize_path } from "@/src/access/match";
import { access_generation, active_rules, type CompiledRule, type CredentialRow } from "@/src/access/store";
import { count, incr } from "@/src/kv";
import { verify_password } from "@/src/settings/passwords";
import { createHash } from "crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Aðgangsstýring: HTTP basic auth on public routes, by rule (src/access/store.ts, managed in Bakvinnsla →
 * Stillingar → Aðgangsstýring). Mounted first in server.ts, so it covers everything the app serves, static files too.
 *
 * - Rules are tried in order; the first enabled rule whose pattern matches the path decides (src/access/match.ts).
 *   No match: the request goes through.
 * - ALLOW lets the request through. AUTH asks for a username and password and takes any of the rule's logins; a
 *   rule without logins lets nobody in.
 * - Never applied to BUILT_IN_EXEMPT (Bakvinnsla, the API, webhooks, upload and secret links, static assets,
 *   /health): they have their own authentication or have to stay reachable, so the rules can't lock anyone out of
 *   Bakvinnsla.
 * - Fails closed: if the rules can't be read (and there's no earlier copy), protected-or-not can't be told, so
 *   everything but the exempt paths gets 503.
 * - Responses behind a login get "Cache-Control: private", so no shared cache ever hands them out.
 */

/** The rule that decides for `path` (a raw request path), or null if none does. */
export const decide = (rules: CompiledRule[], path: string): CompiledRule | null => {
    const paths = candidates(normalize_path(path));
    return rules.find((r) => paths.some((p) => r.re.test(p))) ?? null;
};

// ---- Logins -------------------------------------------------------------------------------------------

/** Verified logins (scrypt is slow on purpose; a browser sends the header with every request). */
const verified = new Map<string, { until: number; generation: number }>();
const VERIFIED_MS = 10 * 60_000;
const VERIFIED_MAX = 5_000;

const parse_basic = (header: string | undefined) => {
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header ?? "");
    if (!m) return null;
    const text = Buffer.from(m[1], "base64").toString("utf8");
    const i = text.indexOf(":");
    return i < 0 ? null : { username: text.slice(0, i), password: text.slice(i + 1) };
};

/** The login of `rule` the Authorization header matches, or null. */
const authenticate = async (rule: CompiledRule, header: string | undefined): Promise<CredentialRow | null> => {
    const given = parse_basic(header);
    if (!given) return null;
    for (const c of rule.credentials.filter((c) => c.username === given.username)) {
        const key = createHash("sha256").update(`${c.id}\n${c.password_hash}\n${header}`).digest("base64url");
        const hit = verified.get(key);
        if (hit && hit.until > Date.now() && hit.generation === access_generation()) return c;
        if (await verify_password(given.password, c.password_hash)) {
            if (verified.size >= VERIFIED_MAX) verified.clear();
            verified.set(key, { until: Date.now() + VERIFIED_MS, generation: access_generation() });
            return c;
        }
    }
    return null;
};

// ---- Throttling wrong passwords ---------------------------------------------------------------------

/** Per address, in Redis (src/kv.ts), so every instance counts together. */
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 20;
const failure_key = (ip: string) => `access_fail:${ip}`;

// ---- Responses --------------------------------------------------------------------------------------

const page = (title: string, text: string) =>
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${title}</title>` +
    `<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#111}h1{font-size:1.25rem}p{color:#555}</style></head>` +
    `<body><h1>${title}</h1><p>${text}</p></body></html>`;

const realm_header = (realm: string) => `Basic realm="${realm.replace(/["\\]/g, "")}", charset="UTF-8"`;

export const access_gate = async (req: Request, res: Response, next: NextFunction) => {
    if (is_exempt(normalize_path(req.path))) return next();

    let rules: CompiledRule[];
    try {
        rules = await active_rules();
    } catch (err) {
        console.error("[access] rules can't be read, refusing:", err);
        res.status(503).setHeader("Retry-After", "30").type("html").send(page("Service unavailable", "Please try again shortly. Vinsamlegast reyndu aftur eftir smástund."));
        return;
    }

    const rule = decide(rules, req.path);
    if (!rule || rule.action === "ALLOW") return next();

    const ip = req.ip ?? "";
    if ((await count(failure_key(ip))) >= MAX_FAILURES) {
        res.status(429).setHeader("Retry-After", String(FAILURE_WINDOW_MS / 1000)).type("html").send(page("Too many attempts", "Wait a while and try again. Of margar tilraunir, reyndu aftur síðar."));
        return;
    }

    const login = await authenticate(rule, req.headers.authorization);
    if (login) {
        res.locals.access_login = login.username;
        // express.static (send) only sets Cache-Control when it isn't set yet.
        res.setHeader("Cache-Control", "private, no-cache");
        return next();
    }

    if (req.headers.authorization) await incr(failure_key(ip), FAILURE_WINDOW_MS);
    res.status(401)
        .setHeader("WWW-Authenticate", realm_header(rule.realm || "Arctic Tern"))
        .setHeader("Cache-Control", "no-store")
        .type("html")
        .send(page("Login required", "This page needs a username and password. Þessi síða krefst notandanafns og lykilorðs."));
};
