import { key_info, looks_like_pgp, peek } from "@/src/links/pgp";
import { storage, storage_key } from "@/src/links/storage";
import {
    complete_file,
    count_files,
    create_file,
    delete_file,
    get_file,
    get_upload_link_by_token,
    list_files,
    set_file_multipart,
    stale_uploads,
    upload_link_status,
    type UploadFileRow,
    type UploadLinkRow,
} from "@/src/links/store";
import { check_password, set_unlock_cookie, unlocked } from "@/src/links/unlock";
import { with_lock } from "@/src/kv";
import { new_id } from "@arctictern/db";
import { set_page_path } from "@/src/i18n";
import express, { NextFunction, Request, Response } from "express";
import { Readable, Transform } from "stream";

/**
 * The public side of upload links, /senda/<token> (and /en/senda/<token>). Mounted before the body parsers (the
 * bodies here are files).
 *
 *   GET    /senda/<token>                   the page: drop files (views/links/upload.ejs, static/js/upload-link.js)
 *   POST   /senda/<token>                   the page's password form
 *   GET    /senda/<token>/lykill.asc        the link's OpenPGP public key
 *   PUT    /senda/<token>/<name>            curl: `curl -T file https://…/senda/<token>/` (curl appends the name)
 *   POST   /senda/<token>/skrar             browser: start a file {name, size, type} → {id, part_size}
 *   PUT    /senda/<token>/skrar/<id>/<n>    browser: part n (1-based), every part but the last exactly part_size
 *   POST   /senda/<token>/skrar/<id>/lokid  browser: done → {name, size}
 *   DELETE /senda/<token>/skrar/<id>        browser: give up on a file
 *
 * Passwords: the page sets a cookie; curl uses basic auth (src/links/unlock.ts). Links that encrypt only take
 * OpenPGP messages (checked on the first bytes), so nothing arrives in plain text by mistake.
 */

/** Part size browsers use: small enough to retry cheaply, above S3's 5 MB minimum. */
export const PART_SIZE = 16 * 1024 * 1024;
const MIN_PART = 5 * 1024 * 1024;
const MAX_PART = 64 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** What OpenPGP adds to a file at most, on top of a size limit set for the plain file. */
const PGP_OVERHEAD = 64 * 1024;

type Ctx = { link: UploadLinkRow };

const router = express.Router({ mergeParams: true });

const fail = (res: Response, status: number, error: string, message?: string) => {
    if (res.headersSent) return;
    res.status(status);
    if ((res.req.headers.accept ?? "").includes("application/json")) res.json({ error, message });
    else res.type("text/plain").send(`${message ?? error}\n`);
};

const ctx = (res: Response) => res.locals.upload as Ctx;

/** Loads the link for /:token/…; 404 if there's no such link. */
const load = async (req: Request, res: Response, next: NextFunction) => {
    const link = await get_upload_link_by_token(String(req.params.token));
    if (!link) return res.status(404).render("links/missing", { kind: "upload" });
    res.locals.upload = { link } satisfies Ctx;
    set_page_path(res, `/senda/${link.token}`);
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
};

/** For the upload endpoints: unlocked, storage there, and the link still open. */
const usable = async (req: Request, res: Response, next: NextFunction) => {
    const { link } = ctx(res);
    const t = res.locals.t.links.upload.errors;
    const u = await unlocked(req, link);
    if (u === "throttled") return fail(res, 429, "throttled", t.throttled);
    if (u !== true) {
        if (u === "missing") res.setHeader("WWW-Authenticate", 'Basic realm="Upload link", charset="UTF-8"');
        return fail(res, 401, u === "missing" ? "password_required" : "wrong_password", u === "missing" ? t.password_required : t.wrong_password);
    }
    if (!storage()) return fail(res, 503, "no_storage", t.no_storage);
    next();
};


/** Takes a slot for a new file, or says why not. */
const start_file = (req: Request, link: UploadLinkRow, data: Omit<Parameters<typeof create_file>[0], "id" | "link_id" | "storage_key" | "uploader_ip" | "encrypted">) =>
    // "Is there room for another file?" + taking it, one at a time per link, across instances (src/kv.ts).
    with_lock(`upload_link:${link.id}`, async () => {
        const status = upload_link_status(link, await count_files(link.id));
        if (status !== "open") return { error: status } as const;
        const id = new_id("upload_file");
        const file = await create_file({
            ...data,
            id,
            link_id: link.id,
            storage_key: storage_key(link.id, id),
            encrypted: link.encryption !== "NONE",
            uploader_ip: req.ip ?? null,
        });
        return { file } as const;
    });

export const clean_name = (raw: string) =>
    raw
        .normalize("NFC")
        .split(/[\\/]/)
        .pop()!
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, 200) || "file";

/** Counts bytes, stops at `max`, and for encrypting links checks the first bytes are an OpenPGP message. */
const guard = (max: number | null, must_be_pgp: boolean) => {
    let seen = 0;
    let checked = !must_be_pgp;
    let head = Buffer.alloc(0);
    const t = new Transform({
        transform(chunk: Buffer, _enc, cb) {
            seen += chunk.length;
            if (max !== null && seen > max) return cb(Object.assign(new Error("too_large"), { code: "too_large" }));
            if (!checked) {
                head = Buffer.concat([head, chunk]);
                if (head.length >= 27) {
                    if (!looks_like_pgp(head)) return cb(Object.assign(new Error("not_encrypted"), { code: "not_encrypted" }));
                    checked = true;
                }
            }
            cb(null, chunk);
        },
        flush(cb) {
            if (!checked && !looks_like_pgp(head)) return cb(Object.assign(new Error("not_encrypted"), { code: "not_encrypted" }));
            cb();
        },
    });
    return { stream: t, size: () => seen };
};

const limit_for = (link: UploadLinkRow) => (link.max_file_bytes === null ? null : link.max_file_bytes + (link.encryption === "NONE" ? 0 : PGP_OVERHEAD));

const upload_error = (res: Response, err: unknown) => {
    const t = res.locals.t.links.upload.errors;
    const code = (err as { code?: string })?.code;
    if (code === "too_large") return fail(res, 413, "too_large", t.too_large);
    if (code === "not_encrypted") return fail(res, 415, "not_encrypted", t.not_encrypted);
    console.error("[upload link] storing failed:", err);
    fail(res, 502, "storage_failed", t.storage_failed);
};

// ---- Page -------------------------------------------------------------------------------------------

const render_page = async (req: Request, res: Response, password_error?: string) => {
    const { link } = ctx(res);
    const u = password_error ? "missing" : await unlocked(req, link);
    const files = await count_files(link.id);
    const status = upload_link_status(link, files);
    res.status(password_error ? 400 : 200).render("links/upload", {
        link,
        status,
        locked: u !== true,
        password_error: password_error ?? null,
        remaining: link.max_files === null ? null : Math.max(0, link.max_files - files),
        base: `/senda/${link.token}`,
        public_url: `${req.protocol}://${req.get("host")}/senda/${link.token}`,
        part_size: PART_SIZE,
        storage_ready: !!storage(),
        fingerprint: link.public_key ? (await key_info(link.public_key)).fingerprint : null,
        received: u === true ? (await list_files(link.id)).filter((f) => f.uploader_ip === req.ip).slice(0, 50) : [],
    });
};

router.get("/:token", load, (req, res, next) => render_page(req, res).catch(next));

router.post("/:token", load, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res, next) => {
    try {
        const { link } = ctx(res);
        const t = res.locals.t.links.common;
        const r = await check_password(req, link, String(req.body?.password ?? ""));
        if (r !== true) return render_page(req, res, r === "throttled" ? t.throttled : t.wrong_password);
        set_unlock_cookie(res, link);
        res.redirect(303, res.locals.url(`/senda/${link.token}`));
    } catch (err) {
        next(err);
    }
});

router.get("/:token/lykill.asc", load, (req, res) => {
    const { link } = ctx(res);
    if (!link.public_key) return fail(res, 404, "no_key");
    res.type("application/pgp-keys").setHeader("Content-Disposition", `attachment; filename="arctictern-${link.token.slice(0, 8)}.asc"`).send(link.public_key);
});

// ---- Browser uploads, in parts ----------------------------------------------------------------------

router.post("/:token/skrar", load, usable, express.json({ limit: "4kb" }), async (req, res, next) => {
    try {
        const { link } = ctx(res);
        const t = res.locals.t.links.upload.errors;
        const name = clean_name(String(req.body?.name ?? ""));
        const size = Number(req.body?.size);
        const part_size = Number(req.body?.part_size ?? PART_SIZE);
        if (!Number.isSafeInteger(part_size) || part_size < MIN_PART || part_size > MAX_PART) return fail(res, 400, "bad_part_size");
        if (link.max_file_bytes !== null && Number.isFinite(size) && size > link.max_file_bytes) return fail(res, 413, "too_large", t.too_large);
        const started = await start_file(req, link, { name, content_type: String(req.body?.type ?? "").slice(0, 100) || null, multipart_id: null, part_size });
        if ("error" in started) return fail(res, 409, started.error!, t[started.error!]);
        const multipart_id = await storage()!.create_multipart(started.file.storage_key);
        await set_file_multipart(started.file.id, multipart_id);
        res.status(201).json({ id: started.file.id, part_size, encrypt: link.encryption !== "NONE" });
    } catch (err) {
        next(err);
    }
});

/** The file being uploaded to this link, still in progress. */
const in_progress = async (res: Response, id: string): Promise<UploadFileRow | null> => {
    const file = await get_file(id);
    return file && file.link_id === ctx(res).link.id && file.state === "UPLOADING" && file.multipart_id ? file : null;
};

router.put("/:token/skrar/:id/:n", load, usable, async (req, res) => {
    const { link } = ctx(res);
    const file = await in_progress(res, String(req.params.id));
    if (!file) return fail(res, 404, "no_upload");
    const n = Number(req.params.n);
    const length = Number(req.headers["content-length"]);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) return fail(res, 400, "bad_part");
    if (!Number.isInteger(length) || length < 1 || length > (file.part_size ?? PART_SIZE)) return fail(res, 400, "bad_part_size");
    const limit = limit_for(link);
    if (limit !== null && (n - 1) * (file.part_size ?? PART_SIZE) + length > limit) return fail(res, 413, "too_large", res.locals.t.links.upload.errors.too_large);
    try {
        let body: Readable = req;
        if (n === 1 && file.encrypted) {
            const { head, stream } = await peek(req, 27);
            if (!looks_like_pgp(head)) return fail(res, 415, "not_encrypted", res.locals.t.links.upload.errors.not_encrypted);
            body = stream;
        }
        await storage()!.put_part(file.storage_key, file.multipart_id!, n, body, length);
        res.status(204).end();
    } catch (err) {
        upload_error(res, err);
    }
});

router.post("/:token/skrar/:id/lokid", load, usable, async (req, res, next) => {
    try {
        const file = await in_progress(res, String(req.params.id));
        if (!file) return fail(res, 404, "no_upload");
        const parts = await storage()!.list_parts(file.storage_key, file.multipart_id!);
        const ps = file.part_size ?? PART_SIZE;
        const ok = parts.length > 0 && parts.every((p, i) => p.n === i + 1 && (i === parts.length - 1 ? p.size <= ps : p.size === ps));
        if (!ok) return fail(res, 400, "parts_incomplete");
        await storage()!.complete_multipart(file.storage_key, file.multipart_id!);
        const size = parts.reduce((s, p) => s + p.size, 0);
        await complete_file(file.id, size);
        res.json({ id: file.id, name: file.name, size });
    } catch (err) {
        next(err);
    }
});

router.delete("/:token/skrar/:id", load, usable, async (req, res, next) => {
    try {
        const file = await in_progress(res, String(req.params.id));
        if (!file) return fail(res, 404, "no_upload");
        await storage()!.abort_multipart(file.storage_key, file.multipart_id!);
        await delete_file(file.id);
        res.status(204).end();
    } catch (err) {
        next(err);
    }
});

// ---- curl: one PUT per file -------------------------------------------------------------------------

router.put("/:token/:name", load, usable, async (req, res) => {
    const { link } = ctx(res);
    const t = res.locals.t.links.upload;
    const limit = limit_for(link);
    const length = Number(req.headers["content-length"]);
    if (limit !== null && Number.isFinite(length) && length > limit) return fail(res, 413, "too_large", t.errors.too_large);

    const started = await start_file(req, link, {
        name: clean_name(String(req.params.name)),
        content_type: (req.headers["content-type"] ?? "").slice(0, 100) || null,
        multipart_id: null,
        part_size: null,
    }).catch(() => null);
    if (!started) return fail(res, 502, "storage_failed", t.errors.storage_failed);
    if ("error" in started) return fail(res, 409, started.error!, t.errors[started.error!]);
    const file = started.file;

    const g = guard(limit, file.encrypted);
    // Listened to from the start: the guard can fail before storage starts reading (which would otherwise be an
    // unhandled 'error'). Storage still sees the stream as errored and rejects.
    let failure: unknown = null;
    g.stream.on("error", (err) => (failure = err));
    req.on("error", (err) => g.stream.destroy(err));
    try {
        await storage()!.put(file.storage_key, req.pipe(g.stream));
        if (failure) throw failure;
        await complete_file(file.id, g.size());
        res.status(201).type("text/plain").send(`${t.curl_received(file.name, g.size())}\n`);
    } catch (err) {
        await storage()!.remove(file.storage_key).catch(() => undefined);
        await delete_file(file.id);
        upload_error(res, err);
    }
});

export const upload_public_router = router;

// ---- Abandoned uploads ------------------------------------------------------------------------------

/** Every hour: uploads started more than a day ago and never finished are aborted and forgotten. */
setInterval(async () => {
    try {
        const s = storage();
        if (!s) return;
        for (const f of await stale_uploads(new Date(Date.now() - 86_400_000))) {
            if (f.multipart_id) await s.abort_multipart(f.storage_key, f.multipart_id);
            else await s.remove(f.storage_key).catch(() => undefined);
            await delete_file(f.id);
        }
    } catch (err) {
        console.error("[upload link] cleaning up abandoned uploads:", err);
    }
}, 3_600_000).unref();
