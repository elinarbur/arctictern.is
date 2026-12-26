import { encrypt_text, key_info, looks_like_pgp } from "@/src/links/pgp";
import { get_secret_link_by_token, secret_status, submit_secret, take_view, wrong_password, type SecretLinkRow } from "@/src/links/store";
import { check_password, set_unlock_cookie, throttled, unlocked } from "@/src/links/unlock";
import { set_page_path } from "@/src/i18n";
import express, { NextFunction, Request, Response } from "express";
import * as openpgp from "openpgp";

/**
 * The public side of secret links, /leyndarmal/<token> (in English /secret/<token>, see localize_path).
 * Mounted before the body parsers, like upload links.
 *
 * REQUEST (someone sends us a secret):
 *   GET  /leyndarmal/<token>             the page; static/js/secret-link.js encrypts to the link's key in the browser
 *   POST /leyndarmal/<token>             the page's form: {message} (an OpenPGP message), or without JavaScript
 *                                        {secret} in plain text, encrypted here on arrival
 *   PUT  /leyndarmal/<token>             curl: the body, plain or already encrypted (`gpg -e … | curl -T - …`)
 *   GET  /leyndarmal/<token>/lykill.asc  the public key
 *
 * SHARE (we show someone a secret): encrypted in Bakvinnsla's browser with a random key that's only in the link's
 * "#" part, which browsers never send. So the server only ever has the ciphertext.
 *   GET  /leyndarmal/<token>             the page, with an "open" button (link previews don't use a view)
 *   POST /leyndarmal/<token>/opna        takes a view → {ciphertext, views_left}; the browser decrypts
 *
 * Passwords (both): the page's form sets a cookie, curl uses basic auth. A SHARE is destroyed after
 * BURN_AFTER wrong passwords.
 */

export const MAX_SECRET_BYTES = 64 * 1024;
const BURN_AFTER = 10;

const router = express.Router({ mergeParams: true });

const link_of = (res: Response) => res.locals.secret as SecretLinkRow;

const load = async (req: Request, res: Response, next: NextFunction) => {
    const link = await get_secret_link_by_token(String(req.params.token));
    if (!link) return res.status(404).render("links/missing", { kind: "secret" });
    res.locals.secret = link;
    set_page_path(res, `/leyndarmal/${link.token}`);
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
};

const reply = (res: Response, status: number, error: string, message: string) => {
    res.status(status);
    if ((res.req.headers.accept ?? "").includes("application/json")) res.json({ error, message });
    else res.type("text/plain").send(`${message}\n`);
};

const render = async (req: Request, res: Response, opts: { password_error?: string; form_error?: string; sent?: boolean } = {}) => {
    const link = link_of(res);
    const u = opts.password_error ? "missing" : await unlocked(req, link);
    res.status(opts.password_error || opts.form_error ? 400 : 200).render("links/secret", {
        link,
        status: secret_status(link),
        locked: u !== true,
        password_error: opts.password_error ?? null,
        form_error: opts.form_error ?? null,
        sent: !!opts.sent,
        base: `/leyndarmal/${link.token}`,
        public_url: `${req.protocol}://${req.get("host")}${res.locals.url(`/leyndarmal/${link.token}`)}`,
        max_bytes: MAX_SECRET_BYTES,
        fingerprint: link.direction === "REQUEST" && link.public_key ? (await key_info(link.public_key)).fingerprint : null,
    });
};

/** A wrong password on the page's form or over basic auth: counted, and a SHARE burns after too many. */
const on_wrong = async (link: SecretLinkRow) => {
    if (link.direction === "SHARE") await wrong_password(link.id, BURN_AFTER);
};

/** A binary OpenPGP message as ASCII armor (no CRC line: optional in RFC 9580, and gpg and openpgp.js do without). */
const armor_message = (binary: Buffer) => {
    const lines = binary.toString("base64").match(/.{1,64}/g) ?? [];
    return ["-----BEGIN PGP MESSAGE-----", "", ...lines, "-----END PGP MESSAGE-----", ""].join("\n");
};

/** Stores a sent secret: an OpenPGP message as it is (armored), anything else encrypted to the link's key first. */
const receive = async (link: SecretLinkRow, body: Buffer | string, ip: string | null) => {
    const raw = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    let armored: string;
    if (looks_like_pgp(raw)) {
        const is_armored = raw[0] === 0x2d;
        try {
            // Parsed only to check it's a readable message; stored as it came (binary armored here).
            if (is_armored) await openpgp.readMessage({ armoredMessage: raw.toString("utf8") });
            else await openpgp.readMessage({ binaryMessage: new Uint8Array(raw) });
        } catch {
            return "unreadable" as const;
        }
        armored = is_armored ? raw.toString("utf8") : armor_message(raw);
    } else {
        armored = await encrypt_text(raw.toString("utf8"), link.public_key!);
    }
    return (await submit_secret(link.id, armored, ip)) ? ("ok" as const) : ("already" as const);
};

router.get("/:token", load, (req, res, next) => render(req, res).catch(next));

router.get("/:token/lykill.asc", load, (req, res) => {
    const link = link_of(res);
    if (link.direction !== "REQUEST" || !link.public_key) return reply(res, 404, "no_key", "No key");
    res.type("application/pgp-keys").setHeader("Content-Disposition", `attachment; filename="arctictern-${link.token.slice(0, 8)}.asc"`).send(link.public_key);
});

/** The page's forms: the password, or the secret itself (REQUEST). */
router.post("/:token", load, express.urlencoded({ extended: false, limit: MAX_SECRET_BYTES * 3 }), async (req, res, next) => {
    try {
        const link = link_of(res);
        const t = res.locals.t.links.common;
        if (typeof req.body?.password === "string") {
            if (link.direction === "SHARE" && secret_status(link) !== "ready") return render(req, res);
            const r = await check_password(req, link, req.body.password);
            if (r !== true) {
                if (r === "wrong") await on_wrong(link);
                return render(req, res, { password_error: r === "throttled" ? t.throttled : t.wrong_password });
            }
            set_unlock_cookie(res, link);
            return res.redirect(303, res.locals.url(`/leyndarmal/${link.token}`));
        }

        const ts = res.locals.t.links.secret;
        if (link.direction !== "REQUEST" || secret_status(link) !== "waiting") return render(req, res);
        if ((await unlocked(req, link)) !== true) return render(req, res);
        const message = typeof req.body?.message === "string" ? req.body.message : "";
        const plain = typeof req.body?.secret === "string" ? req.body.secret : "";
        const value = message || plain;
        if (!value.trim()) return render(req, res, { form_error: ts.errors.empty });
        if (Buffer.byteLength(value) > MAX_SECRET_BYTES * 2) return render(req, res, { form_error: ts.errors.too_large });
        // The JavaScript form only ever sends OpenPGP messages.
        if (message && !looks_like_pgp(Buffer.from(message))) return render(req, res, { form_error: ts.errors.unreadable });
        const r = await receive(link, value, req.ip ?? null);
        if (r === "unreadable") return render(req, res, { form_error: ts.errors.unreadable });
        res.redirect(303, res.locals.url(`/leyndarmal/${link.token}`));
    } catch (err) {
        next(err);
    }
});

/** curl: the secret as the body. */
router.put("/:token", load, express.raw({ type: () => true, limit: MAX_SECRET_BYTES * 2 }), async (req, res, next) => {
    try {
        const link = link_of(res);
        const ts = res.locals.t.links.secret;
        const t = res.locals.t.links.common;
        if (link.direction !== "REQUEST") return reply(res, 405, "not_a_request", ts.errors.not_a_request);
        const u = await unlocked(req, link);
        if (u !== true) {
            if (u === "missing") res.setHeader("WWW-Authenticate", 'Basic realm="Secret link", charset="UTF-8"');
            return reply(res, u === "throttled" ? 429 : 401, u, u === "throttled" ? t.throttled : u === "missing" ? t.password_required : t.wrong_password);
        }
        if (secret_status(link) !== "waiting") return reply(res, 409, "closed", ts.errors.closed);
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (!body.length) return reply(res, 400, "empty", ts.errors.empty);
        const r = await receive(link, body, req.ip ?? null);
        if (r === "unreadable") return reply(res, 400, "unreadable", ts.errors.unreadable);
        if (r === "already") return reply(res, 409, "closed", ts.errors.closed);
        reply(res, 201, "ok", ts.curl_received);
    } catch (err) {
        next(err);
    }
});

/** SHARE: one view. */
router.post("/:token/opna", load, async (req, res, next) => {
    try {
        const link = link_of(res);
        const ts = res.locals.t.links.secret;
        if (link.direction !== "SHARE") return reply(res, 404, "not_a_share", "Not found");
        if (await throttled(link, req)) return reply(res, 429, "throttled", res.locals.t.links.common.throttled);
        const u = await unlocked(req, link);
        if (u !== true) {
            if (u === "wrong") await on_wrong(link);
            return reply(res, 401, "password_required", res.locals.t.links.common.password_required);
        }
        if (secret_status(link) !== "ready") return reply(res, 410, "gone", ts.gone);
        const view = await take_view(link.id);
        if (!view) return reply(res, 410, "gone", ts.gone);
        res.json({ ciphertext: view.ciphertext, views_left: view.views_left, note: view.views_left ? ts.shown_more(view.views_left) : null });
    } catch (err) {
        next(err);
    }
});

export const secret_public_router = router;
