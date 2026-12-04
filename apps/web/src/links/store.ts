import { demo_mode } from "@/src/payments/store";
import { db, is_id, new_id } from "@arctictern/db";
import { randomBytes } from "crypto";

/**
 * Upload links (people send us files, /senda/<token>) and secret links (a secret asked for or shared,
 * /leyndarmal/<token>). Postgres via Prisma, or in memory in demo mode. File bytes are in object storage
 * (src/links/storage.ts); this only has the records.
 */

export type Encryption = "NONE" | "SERVER_KEY" | "OWN_KEY";

/** The unguessable part of a link's URL: 24 characters of base64url (144 bits). */
export const new_token = () => randomBytes(18).toString("base64url");
export const TOKEN = /^[A-Za-z0-9_-]{24}$/;

// ---- Upload links -----------------------------------------------------------------------------------

export type UploadLinkRow = {
    id: string;
    token: string;
    label: string;
    message: string | null;
    password_hash: string | null;
    expires_at: Date | null;
    max_files: number | null;
    max_file_bytes: number | null;
    encryption: Encryption;
    public_key: string | null;
    private_key_enc: string | null;
    closed_at: Date | null;
    created_by: string | null;
    created_at: Date;
    updated_at: Date;
};

export type FileState = "UPLOADING" | "COMPLETE";

export type UploadFileRow = {
    id: string;
    link_id: string;
    name: string;
    content_type: string | null;
    size: number;
    encrypted: boolean;
    state: FileState;
    storage_key: string;
    multipart_id: string | null;
    part_size: number | null;
    uploader_ip: string | null;
    created_at: Date;
    completed_at: Date | null;
};

/** Demo mode hands out copies, like the database would (a caller's row doesn't change under it). */
const copy = <T extends object>(row: T | undefined): T | null => (row ? { ...row } : null);

const demo = { uploads: [] as UploadLinkRow[], files: [] as UploadFileRow[], secrets: [] as SecretLinkRow[] };

/** Prisma gives BigInt columns as bigint; sizes here are numbers (well within 2^53). */
const link_row = (r: Record<string, unknown>): UploadLinkRow => ({ ...(r as UploadLinkRow), max_file_bytes: r.max_file_bytes === null ? null : Number(r.max_file_bytes) });
const file_row = (r: Record<string, unknown>): UploadFileRow => ({ ...(r as UploadFileRow), size: Number(r.size) });

export type UploadLinkStatus = "open" | "closed" | "expired" | "full";

/** Whether a link takes uploads; `files` = the files it has (finished or on their way). */
export const upload_link_status = (link: UploadLinkRow, files: number, now = new Date()): UploadLinkStatus => {
    if (link.closed_at) return "closed";
    if (link.expires_at && link.expires_at <= now) return "expired";
    if (link.max_files !== null && files >= link.max_files) return "full";
    return "open";
};

export const list_upload_links = async (): Promise<(UploadLinkRow & { files: number; bytes: number })[]> => {
    let links: UploadLinkRow[];
    let stats: { link_id: string; files: number; bytes: number }[];
    if (demo_mode()) {
        links = demo.uploads.map((l) => ({ ...l }));
        stats = links.map((l) => {
            const fs = demo.files.filter((f) => f.link_id === l.id && f.state === "COMPLETE");
            return { link_id: l.id, files: fs.length, bytes: fs.reduce((s, f) => s + f.size, 0) };
        });
    } else {
        links = (await db().uploadLink.findMany()).map(link_row);
        const groups = await db().uploadFile.groupBy({ by: ["link_id"], where: { state: "COMPLETE" }, _count: { _all: true }, _sum: { size: true } });
        stats = groups.map((g) => ({ link_id: g.link_id, files: g._count._all, bytes: Number(g._sum.size ?? 0) }));
    }
    return links
        .map((l) => ({ ...l, files: stats.find((s) => s.link_id === l.id)?.files ?? 0, bytes: stats.find((s) => s.link_id === l.id)?.bytes ?? 0 }))
        .sort((a, b) => +b.created_at - +a.created_at);
};

export const get_upload_link = async (id: string): Promise<UploadLinkRow | null> => {
    if (!is_id(id, "upload_link")) return null;
    if (demo_mode()) return copy(demo.uploads.find((l) => l.id === id));
    const r = await db().uploadLink.findUnique({ where: { id } });
    return r ? link_row(r) : null;
};

export const get_upload_link_by_token = async (token: string): Promise<UploadLinkRow | null> => {
    if (!TOKEN.test(token)) return null;
    if (demo_mode()) return copy(demo.uploads.find((l) => l.token === token));
    const r = await db().uploadLink.findUnique({ where: { token } });
    return r ? link_row(r) : null;
};

export type UploadLinkInput = Omit<UploadLinkRow, "id" | "token" | "created_at" | "updated_at" | "closed_at">;

export const create_upload_link = async (data: UploadLinkInput): Promise<UploadLinkRow> => {
    const row = { id: new_id("upload_link"), token: new_token(), closed_at: null, ...data };
    if (demo_mode()) {
        const created = { ...row, created_at: new Date(), updated_at: new Date() };
        demo.uploads.push(created);
        return created;
    }
    return link_row(await db().uploadLink.create({ data: { ...row, max_file_bytes: row.max_file_bytes === null ? null : BigInt(row.max_file_bytes) } }));
};

export const update_upload_link = async (id: string, data: Partial<Pick<UploadLinkRow, "label" | "message" | "password_hash" | "expires_at" | "max_files" | "max_file_bytes" | "closed_at">>) => {
    if (demo_mode()) {
        const l = demo.uploads.find((l) => l.id === id);
        if (l) Object.assign(l, data, { updated_at: new Date() });
        return;
    }
    const { max_file_bytes, ...rest } = data;
    await db().uploadLink.update({ where: { id }, data: { ...rest, ...(max_file_bytes !== undefined ? { max_file_bytes: max_file_bytes === null ? null : BigInt(max_file_bytes) } : {}) } });
};

/** Deletes a link and its file records; the caller removes the files from storage (returned). */
export const delete_upload_link = async (id: string): Promise<UploadFileRow[]> => {
    const files = await list_files(id, true);
    if (demo_mode()) {
        demo.uploads = demo.uploads.filter((l) => l.id !== id);
        demo.files = demo.files.filter((f) => f.link_id !== id);
    } else {
        await db().uploadLink.delete({ where: { id } });
    }
    return files;
};

// ---- Files ------------------------------------------------------------------------------------------

/** A link's files, newest first; finished ones only unless `all`. */
export const list_files = async (link_id: string, all = false): Promise<UploadFileRow[]> => {
    const rows = demo_mode()
        ? demo.files.filter((f) => f.link_id === link_id).map((f) => ({ ...f }))
        : (await db().uploadFile.findMany({ where: { link_id } })).map(file_row);
    return rows.filter((f) => all || f.state === "COMPLETE").sort((a, b) => +b.created_at - +a.created_at);
};

/** Files a link has towards its limit: finished, and on their way (so two uploads at once can't both take the last slot). */
export const count_files = async (link_id: string) => {
    if (demo_mode()) return demo.files.filter((f) => f.link_id === link_id).length;
    return db().uploadFile.count({ where: { link_id } });
};

export const get_file = async (id: string): Promise<UploadFileRow | null> => {
    if (!is_id(id, "upload_file")) return null;
    if (demo_mode()) return copy(demo.files.find((f) => f.id === id));
    const r = await db().uploadFile.findUnique({ where: { id } });
    return r ? file_row(r) : null;
};

export type FileInput = Pick<UploadFileRow, "id" | "link_id" | "name" | "content_type" | "encrypted" | "storage_key" | "multipart_id" | "part_size" | "uploader_ip">;

export const create_file = async (data: FileInput): Promise<UploadFileRow> => {
    const row: UploadFileRow = { ...data, size: 0, state: "UPLOADING", created_at: new Date(), completed_at: null };
    if (demo_mode()) {
        demo.files.push(row);
        return { ...row };
    }
    return file_row(await db().uploadFile.create({ data: { ...data } }));
};

export const set_file_multipart = async (id: string, multipart_id: string) => {
    if (demo_mode()) {
        const f = demo.files.find((f) => f.id === id);
        if (f) f.multipart_id = multipart_id;
        return;
    }
    await db().uploadFile.update({ where: { id }, data: { multipart_id } });
};

export const complete_file = async (id: string, size: number) => {
    const data = { state: "COMPLETE" as const, size, completed_at: new Date(), multipart_id: null };
    if (demo_mode()) {
        const f = demo.files.find((f) => f.id === id);
        if (f) Object.assign(f, data);
        return;
    }
    await db().uploadFile.update({ where: { id }, data: { ...data, size: BigInt(size) } });
};

export const delete_file = async (id: string) => {
    if (demo_mode()) demo.files = demo.files.filter((f) => f.id !== id);
    else await db().uploadFile.deleteMany({ where: { id } });
};

/** Uploads started before `before` and never finished (abandoned). */
export const stale_uploads = async (before: Date): Promise<UploadFileRow[]> => {
    if (demo_mode()) return demo.files.filter((f) => f.state === "UPLOADING" && f.created_at < before).map((f) => ({ ...f }));
    return (await db().uploadFile.findMany({ where: { state: "UPLOADING", created_at: { lt: before } } })).map(file_row);
};

// ---- Secret links -----------------------------------------------------------------------------------

export type SecretDirection = "REQUEST" | "SHARE";

export type SecretLinkRow = {
    id: string;
    token: string;
    direction: SecretDirection;
    label: string;
    message: string | null;
    password_hash: string | null;
    expires_at: Date | null;
    encryption: Encryption;
    public_key: string | null;
    private_key_enc: string | null;
    ciphertext: string | null;
    max_views: number;
    views: number;
    failed_passwords: number;
    submitted_at: Date | null;
    submitted_ip: string | null;
    last_viewed_at: Date | null;
    burned_at: Date | null;
    created_by: string | null;
    created_at: Date;
    updated_at: Date;
};

export type SecretStatus = "waiting" | "received" | "ready" | "viewed" | "expired" | "burned";

/**
 * REQUEST: waiting (for the secret) → received; SHARE: ready → viewed (all views used). Either: expired, or
 * burned (destroyed by hand or after too many wrong passwords).
 */
export const secret_status = (s: SecretLinkRow, now = new Date()): SecretStatus => {
    if (s.direction === "REQUEST") {
        if (s.submitted_at) return s.burned_at ? "burned" : "received";
        if (s.burned_at) return "burned";
        return s.expires_at && s.expires_at <= now ? "expired" : "waiting";
    }
    if (s.views >= s.max_views) return "viewed";
    if (s.burned_at) return "burned";
    return s.expires_at && s.expires_at <= now ? "expired" : "ready";
};

/** Whether the link's page still does anything (asks for, or shows, the secret). */
export const secret_open = (s: SecretLinkRow, now = new Date()) => {
    const status = secret_status(s, now);
    return status === "waiting" || status === "ready";
};

export const list_secret_links = async (): Promise<SecretLinkRow[]> => {
    const rows = demo_mode() ? demo.secrets.map((s) => ({ ...s })) : ((await db().secretLink.findMany()) as SecretLinkRow[]);
    return rows.sort((a, b) => +b.created_at - +a.created_at);
};

export const get_secret_link = async (id: string): Promise<SecretLinkRow | null> => {
    if (!is_id(id, "secret_link")) return null;
    if (demo_mode()) return copy(demo.secrets.find((s) => s.id === id));
    return (await db().secretLink.findUnique({ where: { id } })) as SecretLinkRow | null;
};

export const get_secret_link_by_token = async (token: string): Promise<SecretLinkRow | null> => {
    if (!TOKEN.test(token)) return null;
    if (demo_mode()) return copy(demo.secrets.find((s) => s.token === token));
    return (await db().secretLink.findUnique({ where: { token } })) as SecretLinkRow | null;
};

export type SecretLinkInput = Pick<
    SecretLinkRow,
    "direction" | "label" | "message" | "password_hash" | "expires_at" | "encryption" | "public_key" | "private_key_enc" | "ciphertext" | "max_views" | "created_by"
>;

export const create_secret_link = async (data: SecretLinkInput): Promise<SecretLinkRow> => {
    const row = { id: new_id("secret_link"), token: new_token(), ...data };
    if (demo_mode()) {
        const created: SecretLinkRow = {
            ...row,
            views: 0,
            failed_passwords: 0,
            submitted_at: null,
            submitted_ip: null,
            last_viewed_at: null,
            burned_at: null,
            created_at: new Date(),
            updated_at: new Date(),
        };
        demo.secrets.push(created);
        return { ...created };
    }
    return (await db().secretLink.create({ data: row })) as SecretLinkRow;
};

/** REQUEST: stores what was sent, once. False if something was already sent (or the link is burned). */
export const submit_secret = async (id: string, ciphertext: string, ip: string | null) => {
    const data = { ciphertext, submitted_at: new Date(), submitted_ip: ip };
    if (demo_mode()) {
        const s = demo.secrets.find((s) => s.id === id);
        if (!s || s.submitted_at || s.burned_at) return false;
        Object.assign(s, data, { updated_at: new Date() });
        return true;
    }
    const r = await db().secretLink.updateMany({ where: { id, submitted_at: null, burned_at: null }, data });
    return r.count === 1;
};

/**
 * SHARE: takes one view. The ciphertext and how many views are left after this one, or null if there are none.
 * The last view wipes the ciphertext from the database.
 */
export const take_view = async (id: string): Promise<{ ciphertext: string; views_left: number } | null> => {
    if (demo_mode()) {
        const s = demo.secrets.find((s) => s.id === id);
        if (!s || s.burned_at || !s.ciphertext || s.views >= s.max_views) return null;
        const ciphertext = s.ciphertext;
        s.views++;
        s.last_viewed_at = new Date();
        if (s.views >= s.max_views) Object.assign(s, { ciphertext: null, burned_at: new Date() });
        return { ciphertext, views_left: s.max_views - s.views };
    }
    return db().$transaction(async (tx) => {
        // Row lock: two people opening the link at once can't both take the last view.
        const rows = await tx.$queryRaw<{ ciphertext: string | null; views: number; max_views: number }[]>`
            SELECT ciphertext, views, max_views FROM secret_links WHERE id = ${id} AND burned_at IS NULL FOR UPDATE`;
        const s = rows[0];
        if (!s || !s.ciphertext || s.views >= s.max_views) return null;
        const last = s.views + 1 >= s.max_views;
        await tx.secretLink.update({
            where: { id },
            data: { views: { increment: 1 }, last_viewed_at: new Date(), ...(last ? { ciphertext: null, burned_at: new Date() } : {}) },
        });
        return { ciphertext: s.ciphertext, views_left: s.max_views - s.views - 1 };
    });
};

/** A wrong password: counted, and after `limit` of them the secret is destroyed. True if it was. */
export const wrong_password = async (id: string, limit: number) => {
    if (demo_mode()) {
        const s = demo.secrets.find((s) => s.id === id);
        if (!s) return false;
        s.failed_passwords++;
        if (s.failed_passwords >= limit) Object.assign(s, { ciphertext: null, burned_at: s.burned_at ?? new Date() });
        return s.failed_passwords >= limit;
    }
    const s = await db().secretLink.update({ where: { id }, data: { failed_passwords: { increment: 1 } } });
    if (s.failed_passwords < limit) return false;
    await db().secretLink.update({ where: { id }, data: { ciphertext: null, burned_at: s.burned_at ?? new Date() } });
    return true;
};

/** Destroys the secret (the ciphertext is wiped; the record stays as a log). */
export const burn_secret = async (id: string) => {
    const data = { ciphertext: null, burned_at: new Date() };
    if (demo_mode()) {
        const s = demo.secrets.find((s) => s.id === id);
        if (s) Object.assign(s, data, { updated_at: new Date() });
        return;
    }
    await db().secretLink.update({ where: { id }, data });
};

export const delete_secret_link = async (id: string) => {
    if (demo_mode()) demo.secrets = demo.secrets.filter((s) => s.id !== id);
    else await db().secretLink.deleteMany({ where: { id } });
};
