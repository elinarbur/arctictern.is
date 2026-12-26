import { DEFAULT_LOCALE, localize_path, type Locale } from "@/src/i18n";
import { decrypt_stream, decrypt_text, key_info, make_link_key, parse_public_key } from "@/src/links/pgp";
import { storage } from "@/src/links/storage";
import {
    burn_secret,
    count_files,
    create_secret_link,
    create_upload_link,
    delete_file,
    delete_secret_link,
    delete_upload_link,
    get_file,
    get_secret_link,
    get_upload_link,
    list_files,
    list_secret_links,
    list_upload_links,
    secret_status,
    update_upload_link,
    upload_link_status,
    type Encryption,
    type SecretLinkRow,
    type UploadLinkRow,
} from "@/src/links/store";
import { checked, h, optional, query, text } from "@/src/portal/forms";
import { tools_page } from "@/src/portal/tools-nav";
import { hash_password } from "@/src/settings/passwords";
import { secrets_available } from "@/src/settings/secrets";
import express, { Request, Response } from "express";

/**
 * Verkfærakassi → Gagnasendingar (/bakvinnsla/verkfaeri/gagnasendingar) and Leyndarmál (/bakvinnsla/verkfaeri/leyndarmal):
 * making upload and secret links, and what came in through them. The public side is src/links/.
 */

type Values = Record<string, string | boolean>;
type Errors = Record<string, string>;

const who = (res: Response): string | null => res.locals.staff?.name ?? null;

const DAY = 86_400_000;
/** Expiry choices, in days (0 = never). */
export const EXPIRY_DAYS = [1, 7, 30, 90, 0] as const;

const expiry = (days: string): Date | null | undefined => {
    const d = Number(days);
    if (!EXPIRY_DAYS.includes(d as (typeof EXPIRY_DAYS)[number])) return undefined;
    return d ? new Date(Date.now() + d * DAY) : null;
};

const content_disposition = (name: string) => `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;

/** The key's fingerprint and user ids for the page (null if the key can't be read). */
const describe_key = async (armored: string | null) => (armored ? await key_info(armored).catch(() => null) : null);

// =====================================================================================================
// Upload links
// =====================================================================================================

const uploads = express.Router();
const uploads_page = tools_page("uploads");
const uploads_base = (res: Response) => `${res.locals.portal_root}/verkfaeri/gagnasendingar`;

uploads.use((req, res, next) => {
    res.locals.uploads_base = uploads_base(res);
    res.locals.upload_url = (token: string) => `${res.locals.public_url}/senda/${token}`;
    res.locals.storage_kind = storage()?.kind ?? null;
    next();
});

uploads.get(
    "/",
    uploads_page,
    h(async (req, res) => {
        const links = await list_upload_links();
        res.render("portal/links/uploads", {
            links: links.map((l) => ({ ...l, status: upload_link_status(l, l.files) })),
        });
    }),
);

const render_upload_form = (res: Response, values: Values, errors: Errors = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/links/upload-new", { values, errors, expiry_days: EXPIRY_DAYS, can_encrypt: secrets_available() });

uploads.get("/nyr", uploads_page, (req, res) =>
    render_upload_form(res, { label: "", message: "", password: "", expires: "7", uses: "single", max_files: "", max_size: "", size_unit: "GB", encryption: secrets_available() ? "SERVER_KEY" : "NONE", own_key: "" }),
);

/** Reads the parts of the form shared by creating and editing a link. */
const read_upload_settings = (req: Request, res: Response) => {
    const e = res.locals.t.portal.uploads.errors;
    const values: Values = {
        label: text(req, "label", 120),
        message: text(req, "message", 1000),
        password: text(req, "password", 200),
        clear_password: checked(req, "clear_password"),
        expires: text(req, "expires", 4),
        uses: text(req, "uses") === "multi" ? "multi" : "single",
        max_files: text(req, "max_files", 6),
        max_size: text(req, "max_size", 10),
        size_unit: text(req, "size_unit") === "MB" ? "MB" : "GB",
    };
    const errors: Errors = {};
    if (!values.label) errors.label = e.label;
    if (values.password && (values.password as string).length < 8) errors.password = e.password;
    const max_files = values.uses === "single" ? 1 : values.max_files ? Number(values.max_files) : null;
    if (max_files !== null && !(Number.isInteger(max_files) && max_files >= 1 && max_files <= 100_000)) errors.max_files = e.max_files;
    let max_bytes: number | null = null;
    if (values.max_size) {
        const n = Number(String(values.max_size).replace(",", "."));
        if (!(n > 0 && n <= 5000)) errors.max_size = e.max_size;
        else max_bytes = Math.round(n * (values.size_unit === "MB" ? 1e6 : 1e9));
    }
    return { values, errors, max_files, max_bytes };
};

uploads.post(
    "/",
    uploads_page,
    h(async (req, res) => {
        const e = res.locals.t.portal.uploads.errors;
        const { values, errors, max_files, max_bytes } = read_upload_settings(req, res);
        values.encryption = (["NONE", "SERVER_KEY", "OWN_KEY"] as const).find((x) => x === text(req, "encryption")) ?? "NONE";
        values.own_key = text(req, "own_key", 20_000);
        const expires_at = expiry(values.expires as string);
        if (expires_at === undefined) errors.expires = e.expires;
        if (values.encryption === "SERVER_KEY" && !secrets_available()) errors.encryption = e.no_settings_key;
        let own: string | null = null;
        if (values.encryption === "OWN_KEY") {
            const parsed = await parse_public_key(values.own_key as string);
            if (parsed.ok) own = parsed.armored;
            else errors.own_key = e[`key_${parsed.error}`];
        }
        if (Object.keys(errors).length) return render_upload_form(res, values, errors);

        const key = values.encryption === "SERVER_KEY" ? await make_link_key(values.label as string, "upload_links.private_key") : null;
        const link = await create_upload_link({
            label: values.label as string,
            message: optional(values.message as string),
            password_hash: values.password ? await hash_password(values.password as string) : null,
            expires_at: expires_at ?? null,
            max_files,
            max_file_bytes: max_bytes,
            encryption: values.encryption as Encryption,
            public_key: key?.public_key ?? own,
            private_key_enc: key?.private_key_enc ?? null,
            created_by: who(res),
        });
        res.redirect(303, res.locals.url(`${uploads_base(res)}/${link.id}`));
    }),
);

const load_upload = async (req: Request) => get_upload_link(String(req.params.id));

const settings_values = (link: UploadLinkRow): Values => ({
    label: link.label,
    message: link.message ?? "",
    password: "",
    expires: "",
    uses: link.max_files === 1 ? "single" : "multi",
    max_files: link.max_files && link.max_files !== 1 ? String(link.max_files) : "",
    max_size: link.max_file_bytes ? String(link.max_file_bytes >= 1e9 ? link.max_file_bytes / 1e9 : link.max_file_bytes / 1e6) : "",
    size_unit: link.max_file_bytes && link.max_file_bytes < 1e9 ? "MB" : "GB",
});

const render_upload = async (res: Response, link: UploadLinkRow, form?: { values: Values; errors: Errors }) => {
    const [files, count] = await Promise.all([list_files(link.id), count_files(link.id)]);
    res.status(form ? 400 : 200).render("portal/links/upload", {
        link,
        files,
        status: upload_link_status(link, count),
        key: await describe_key(link.public_key),
        values: form?.values ?? settings_values(link),
        errors: form?.errors ?? {},
        expiry_days: EXPIRY_DAYS,
        saved: query(res.req, "vistad"),
    });
};

uploads.get(
    "/:id",
    uploads_page,
    h(async (req, res, next) => {
        const link = await load_upload(req);
        if (!link) return next();
        await render_upload(res, link);
    }),
);

/** Saves the link's settings (expiry is only changed when a new one is picked). */
uploads.post(
    "/:id",
    uploads_page,
    h(async (req, res, next) => {
        const link = await load_upload(req);
        if (!link) return next();
        const { values, errors, max_files, max_bytes } = read_upload_settings(req, res);
        const expires_at = values.expires ? expiry(values.expires as string) : undefined;
        if (values.expires && expires_at === undefined) errors.expires = res.locals.t.portal.uploads.errors.expires;
        if (Object.keys(errors).length) return render_upload(res, link, { values, errors });
        await update_upload_link(link.id, {
            label: values.label as string,
            message: optional(values.message as string),
            max_files,
            max_file_bytes: max_bytes,
            ...(expires_at !== undefined ? { expires_at } : {}),
            ...(values.password ? { password_hash: await hash_password(values.password as string) } : values.clear_password ? { password_hash: null } : {}),
        });
        res.redirect(303, res.locals.url(`${uploads_base(res)}/${link.id}?vistad=1`));
    }),
);

uploads.post(
    "/:id/loka",
    uploads_page,
    h(async (req, res, next) => {
        const link = await load_upload(req);
        if (!link) return next();
        await update_upload_link(link.id, { closed_at: link.closed_at ? null : new Date() });
        res.redirect(303, res.locals.url(`${uploads_base(res)}/${link.id}`));
    }),
);

uploads.post(
    "/:id/eyda",
    uploads_page,
    h(async (req, res, next) => {
        const link = await load_upload(req);
        if (!link) return next();
        const s = storage();
        for (const f of await delete_upload_link(link.id)) {
            if (!s) break;
            if (f.multipart_id) await s.abort_multipart(f.storage_key, f.multipart_id);
            else await s.remove(f.storage_key).catch((err) => console.error("[upload link] removing", f.storage_key, err));
        }
        res.redirect(303, res.locals.url(uploads_base(res)));
    }),
);

/** A file: as stored, or (?afkodad=1, links with our own key) decrypted on the way. */
uploads.get(
    "/:id/skrar/:file",
    h(async (req, res, next) => {
        const link = await load_upload(req);
        const file = await get_file(String(req.params.file));
        const s = storage();
        if (!link || !file || file.link_id !== link.id || file.state !== "COMPLETE" || !s) return next();
        const object = await s.get(file.storage_key);
        const decrypted = file.encrypted && link.private_key_enc && query(req, "afkodad") === "1";
        res.setHeader("Cache-Control", "no-store");
        if (decrypted) {
            const name = file.name.replace(/\.(gpg|pgp|asc)$/i, "") || "file";
            const body = await decrypt_stream(object.body, link.private_key_enc!, "upload_links.private_key");
            res.setHeader("Content-Type", "application/octet-stream");
            res.setHeader("Content-Disposition", content_disposition(name));
            body.on("error", (err) => {
                console.error("[upload link] decrypting", file.id, err);
                res.destroy(err);
            });
            body.pipe(res);
            return;
        }
        const name = file.encrypted && !/\.(gpg|pgp|asc)$/i.test(file.name) ? `${file.name}.gpg` : file.name;
        res.setHeader("Content-Type", file.encrypted ? "application/pgp-encrypted" : "application/octet-stream");
        res.setHeader("Content-Length", String(object.size));
        res.setHeader("Content-Disposition", content_disposition(name));
        object.body.on("error", (err) => res.destroy(err));
        object.body.pipe(res);
    }),
);

uploads.post(
    "/:id/skrar/:file/eyda",
    uploads_page,
    h(async (req, res, next) => {
        const link = await load_upload(req);
        const file = await get_file(String(req.params.file));
        if (!link || !file || file.link_id !== link.id) return next();
        await storage()?.remove(file.storage_key).catch((err) => console.error("[upload link] removing", file.storage_key, err));
        await delete_file(file.id);
        res.redirect(303, res.locals.url(`${uploads_base(res)}/${link.id}`));
    }),
);

export const uploads_router = uploads;

// =====================================================================================================
// Secret links
// =====================================================================================================

const secrets = express.Router();
const secrets_page = tools_page("secrets");
const secrets_base = (res: Response) => `${res.locals.portal_root}/verkfaeri/leyndarmal`;

secrets.use((req, res, next) => {
    res.locals.secrets_base = secrets_base(res);
    res.locals.secret_url = (token: string, locale: Locale = DEFAULT_LOCALE) => `${res.locals.public_url}${localize_path(`/leyndarmal/${token}`, locale)}`;
    next();
});

secrets.get(
    "/",
    secrets_page,
    h(async (req, res) => {
        const links = await list_secret_links();
        res.render("portal/links/secrets", { links: links.map((l) => ({ ...l, status: secret_status(l) })) });
    }),
);

const render_secret_form = (res: Response, direction: "REQUEST" | "SHARE", values: Values, errors: Errors = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/links/secret-new", { direction, values, errors, expiry_days: EXPIRY_DAYS, can_encrypt: secrets_available() });

secrets.get("/ny", secrets_page, (req, res) => {
    const direction = query(req, "tegund") === "deila" ? "SHARE" : "REQUEST";
    render_secret_form(res, direction, { label: "", message: "", password: "", expires: "7", max_views: "1", encryption: "SERVER_KEY", own_key: "", ciphertext: "" });
});

secrets.post(
    "/",
    secrets_page,
    h(async (req, res) => {
        const e = res.locals.t.portal.secrets.errors;
        const direction = text(req, "direction") === "SHARE" ? "SHARE" : "REQUEST";
        const values: Values = {
            label: text(req, "label", 120),
            message: text(req, "message", 1000),
            password: text(req, "password", 200),
            expires: text(req, "expires", 4),
            max_views: text(req, "max_views", 3),
            encryption: text(req, "encryption") === "OWN_KEY" ? "OWN_KEY" : "SERVER_KEY",
            own_key: text(req, "own_key", 20_000),
            // SHARE: encrypted in the browser (static/js/secret-share.js); the plain text never comes here.
            ciphertext: text(req, "ciphertext", 200_000),
        };
        const errors: Errors = {};
        if (!values.label) errors.label = e.label;
        if (values.password && (values.password as string).length < 8) errors.password = e.password;
        const expires_at = expiry(values.expires as string);
        if (expires_at === undefined) errors.expires = e.expires;
        const max_views = Number(values.max_views);
        let public_key: string | null = null;
        if (direction === "SHARE") {
            if (!(Number.isInteger(max_views) && max_views >= 1 && max_views <= 100)) errors.max_views = e.max_views;
            if (!/^[A-Za-z0-9_-]{30,}$/.test(values.ciphertext as string)) errors.secret = e.secret;
        } else if (values.encryption === "OWN_KEY") {
            const parsed = await parse_public_key(values.own_key as string);
            if (parsed.ok) public_key = parsed.armored;
            else errors.own_key = res.locals.t.portal.uploads.errors[`key_${parsed.error}`];
        } else if (!secrets_available()) {
            errors.encryption = res.locals.t.portal.uploads.errors.no_settings_key;
        }
        // The browser's encryption can't be shown again: the staff member types the secret again.
        if (Object.keys(errors).length) return render_secret_form(res, direction, { ...values, ciphertext: "" }, errors);

        const key = direction === "REQUEST" && values.encryption === "SERVER_KEY" ? await make_link_key(values.label as string, "secret_links.private_key") : null;
        const link = await create_secret_link({
            direction,
            label: values.label as string,
            message: optional(values.message as string),
            password_hash: values.password ? await hash_password(values.password as string) : null,
            expires_at: expires_at ?? null,
            encryption: direction === "SHARE" ? "NONE" : (values.encryption as Encryption),
            public_key: key?.public_key ?? public_key,
            private_key_enc: key?.private_key_enc ?? null,
            ciphertext: direction === "SHARE" ? (values.ciphertext as string) : null,
            max_views: direction === "SHARE" ? max_views : 1,
            created_by: who(res),
        });
        // SHARE: the page puts the key (kept in the browser) after the "#" of the link it shows.
        const ref = text(req, "share_ref", 40);
        res.redirect(303, res.locals.url(`${secrets_base(res)}/${link.id}${direction === "SHARE" && /^[0-9a-f]{24}$/.test(ref) ? `?lykill=${ref}` : ""}`));
    }),
);

const load_secret = async (req: Request) => get_secret_link(String(req.params.id));

const render_secret = async (res: Response, link: SecretLinkRow, revealed: string | null = null, reveal_error: string | null = null) => {
    res.render("portal/links/secret", {
        link,
        status: secret_status(link),
        key: link.direction === "REQUEST" ? await describe_key(link.public_key) : null,
        revealed,
        reveal_error,
        // SHARE, just made: the browser has the key under this ref (static/js/secret-share.js).
        share_ref: /^[0-9a-f]{24}$/.test(query(res.req, "lykill")) ? query(res.req, "lykill") : null,
    });
};

secrets.get(
    "/:id",
    secrets_page,
    h(async (req, res, next) => {
        const link = await load_secret(req);
        if (!link) return next();
        await render_secret(res, link);
    }),
);

/** REQUEST with our own key: decrypts what was sent, for this one page view. */
secrets.post(
    "/:id/syna",
    secrets_page,
    h(async (req, res, next) => {
        const link = await load_secret(req);
        if (!link) return next();
        if (link.direction !== "REQUEST" || !link.ciphertext || !link.private_key_enc) return render_secret(res, link);
        res.setHeader("Cache-Control", "no-store");
        try {
            await render_secret(res, link, await decrypt_text(link.ciphertext, link.private_key_enc, "secret_links.private_key"));
        } catch (err) {
            console.error("[secret link] decrypting", link.id, err);
            await render_secret(res, link, null, res.locals.t.portal.secrets.decrypt_failed);
        }
    }),
);

/** The OpenPGP message as a file (to decrypt elsewhere, e.g. with one's own key). */
secrets.get(
    "/:id/skeyti.asc",
    h(async (req, res, next) => {
        const link = await load_secret(req);
        if (!link || link.direction !== "REQUEST" || !link.ciphertext) return next();
        res.setHeader("Cache-Control", "no-store");
        res.type("application/pgp-encrypted").setHeader("Content-Disposition", content_disposition(`secret-${link.token.slice(0, 8)}.asc`)).send(link.ciphertext);
    }),
);

secrets.post(
    "/:id/eyda-leyndarmali",
    secrets_page,
    h(async (req, res, next) => {
        const link = await load_secret(req);
        if (!link) return next();
        await burn_secret(link.id);
        res.redirect(303, res.locals.url(`${secrets_base(res)}/${link.id}`));
    }),
);

secrets.post(
    "/:id/eyda",
    secrets_page,
    h(async (req, res, next) => {
        const link = await load_secret(req);
        if (!link) return next();
        await delete_secret_link(link.id);
        res.redirect(303, res.locals.url(secrets_base(res)));
    }),
);

export const secrets_router = secrets;
