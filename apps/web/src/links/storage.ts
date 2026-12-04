import { deploy_env } from "@/src/portal/auth/deploy-env";
import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    ListPartsCommand,
    S3Client,
    UploadPartCommand,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { createReadStream, createWriteStream } from "fs";
import { mkdir, readdir, rm, stat } from "fs/promises";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";

/**
 * Object storage for files uploaded to upload links: S3-compatible (Cloudflare R2) when configured, otherwise
 * (outside production) a folder in the system temp directory.
 *
 *   S3_ENDPOINT            https://<account id>.r2.cloudflarestorage.com
 *   S3_BUCKET              the bucket
 *   S3_ACCESS_KEY_ID       an R2 API token's access key (Object Read & Write on that bucket)
 *   S3_SECRET_ACCESS_KEY
 *   S3_REGION              optional, "auto" for R2
 *   S3_PREFIX              optional key prefix, default "upload-links/"
 *
 * Browsers upload in parts (S3 multipart): each part is one request, so a large upload survives a dropped
 * connection (a part is retried, not the file) and no proxy body limit gets in the way. R2 wants every part but the last to be the same size, so the
 * uploader declares one part size and sticks to it. curl uploads arrive as one stream and go up with lib-storage.
 */

export type StoredObject = { body: Readable; size: number };

export interface Storage {
    readonly kind: "s3" | "local";
    /** A whole object from a stream of unknown length. */
    put(key: string, body: Readable): Promise<void>;
    create_multipart(key: string): Promise<string>;
    put_part(key: string, upload_id: string, n: number, body: Readable, length: number): Promise<void>;
    /** Part numbers and sizes received so far. */
    list_parts(key: string, upload_id: string): Promise<{ n: number; size: number; etag: string }[]>;
    complete_multipart(key: string, upload_id: string): Promise<void>;
    abort_multipart(key: string, upload_id: string): Promise<void>;
    get(key: string): Promise<StoredObject>;
    remove(key: string): Promise<void>;
}

const s3_storage = (): Storage => {
    const bucket = process.env.S3_BUCKET!;
    const client = new S3Client({
        endpoint: process.env.S3_ENDPOINT,
        region: process.env.S3_REGION || "auto",
        credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID!, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY! },
        // R2 doesn't do the newer default checksums on every operation.
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
    });
    const list_parts = async (key: string, upload_id: string) => {
        const parts: { n: number; size: number; etag: string }[] = [];
        let marker: string | undefined;
        do {
            const r = await client.send(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: upload_id, PartNumberMarker: marker }));
            for (const p of r.Parts ?? []) parts.push({ n: p.PartNumber!, size: p.Size ?? 0, etag: p.ETag! });
            marker = r.IsTruncated ? r.NextPartNumberMarker : undefined;
        } while (marker);
        return parts.sort((a, b) => a.n - b.n);
    };
    return {
        kind: "s3",
        async put(key, body) {
            await new Upload({ client, params: { Bucket: bucket, Key: key, Body: body }, partSize: 8 * 1024 * 1024, queueSize: 2 }).done();
        },
        async create_multipart(key) {
            const r = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key }));
            return r.UploadId!;
        },
        async put_part(key, upload_id, n, body, length) {
            await client.send(new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: upload_id, PartNumber: n, Body: body, ContentLength: length }));
        },
        list_parts,
        async complete_multipart(key, upload_id) {
            const parts = await list_parts(key, upload_id);
            await client.send(
                new CompleteMultipartUploadCommand({
                    Bucket: bucket,
                    Key: key,
                    UploadId: upload_id,
                    MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.n, ETag: p.etag })) },
                }),
            );
        },
        async abort_multipart(key, upload_id) {
            await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: upload_id })).catch(() => undefined);
        },
        async get(key) {
            const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
            return { body: r.Body as Readable, size: Number(r.ContentLength ?? 0) };
        },
        async remove(key) {
            await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
        },
    };
};

/** Development: files in <tmp>/arctictern-upload-links; parts in a folder next to them until completed. */
const local_storage = (): Storage => {
    const root = path.join(os.tmpdir(), "arctictern-upload-links");
    const file = (key: string) => path.join(root, key.replace(/[^A-Za-z0-9._-]/g, "_"));
    const parts_dir = (key: string, upload_id: string) => `${file(key)}.parts-${upload_id}`;
    const list_parts = async (key: string, upload_id: string) => {
        const dir = parts_dir(key, upload_id);
        const names = await readdir(dir).catch(() => [] as string[]);
        const parts = await Promise.all(names.filter((n) => /^\d+$/.test(n)).map(async (n) => ({ n: Number(n), size: (await stat(path.join(dir, n))).size, etag: n })));
        return parts.sort((a, b) => a.n - b.n);
    };
    return {
        kind: "local",
        async put(key, body) {
            await mkdir(root, { recursive: true });
            await pipeline(body, createWriteStream(file(key)));
        },
        async create_multipart(key) {
            const id = Math.random().toString(36).slice(2);
            await mkdir(parts_dir(key, id), { recursive: true });
            return id;
        },
        async put_part(key, upload_id, n, body) {
            await pipeline(body, createWriteStream(path.join(parts_dir(key, upload_id), String(n))));
        },
        list_parts,
        async complete_multipart(key, upload_id) {
            const out = createWriteStream(file(key));
            for (const p of await list_parts(key, upload_id)) {
                await pipeline(createReadStream(path.join(parts_dir(key, upload_id), String(p.n))), out, { end: false });
            }
            await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
            await rm(parts_dir(key, upload_id), { recursive: true, force: true });
        },
        async abort_multipart(key, upload_id) {
            await rm(parts_dir(key, upload_id), { recursive: true, force: true });
        },
        async get(key) {
            const size = (await stat(file(key))).size;
            return { body: createReadStream(file(key)), size };
        },
        async remove(key) {
            await rm(file(key), { force: true });
        },
    };
};

let instance: Storage | null | undefined;

/** The storage, or null if none is configured (production without S3_*). */
export const storage = (): Storage | null => {
    if (instance !== undefined) return instance;
    const { S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
    if (S3_ENDPOINT && S3_BUCKET && S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY) instance = s3_storage();
    else instance = deploy_env() === "production" ? null : local_storage();
    return instance;
};

export const storage_key = (link_id: string, file_id: string) => `${process.env.S3_PREFIX ?? "upload-links/"}${link_id}/${file_id}`;
