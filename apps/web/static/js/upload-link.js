// Upload links (/senda/<token>, views/links/upload.ejs): drop or choose files, and they're sent in parts of
// exactly `part_size` bytes (the last one shorter), one file at a time. If the link encrypts, each file is
// encrypted with openpgp.js to the link's public key as it's read, so neither the whole file nor its plain text
// ever needs to be in memory or on the wire. See src/links/upload-public.ts for the endpoints.
(() => {
    const config_el = document.getElementById("upload_config");
    const root = document.querySelector("[data-upload-root]");
    if (!config_el || !root) return;
    const cfg = JSON.parse(config_el.textContent);
    const T = cfg.text;

    const drop = root.querySelector("[data-drop]");
    const input = root.querySelector("[data-file-input]");
    const list = root.querySelector("[data-file-list]");

    let remaining = cfg.remaining; // null: no limit
    let openpgp = null;
    let key = null;
    const queue = [];
    let running = false;

    const bytes = (n) => {
        const units = ["B", "KB", "MB", "GB", "TB"];
        let i = 0;
        while (n >= 1000 && i < units.length - 1) (n /= 1000), i++;
        return `${n.toFixed(n < 10 && i ? 1 : 0)} ${units[i]}`;
    };

    const el = (tag, cls, text) => {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    };

    /** One row in the list: name, size, a progress bar and a status line. */
    const row = (file) => {
        const li = el("li", "bg-gray-50 px-4 py-3");
        const top = el("div", "flex items-center justify-between gap-3 text-sm");
        const name = el("span", "min-w-0 truncate font-medium", file.name);
        const right = el("span", "flex shrink-0 items-center gap-3 text-xs text-black/50 tabular-nums");
        const size = el("span", "", bytes(file.size));
        const cancel = el("button", "text-black/60 underline underline-offset-2 hover:text-black", T.cancel);
        cancel.type = "button";
        right.append(size, cancel);
        top.append(name, right);
        const bar = el("div", "mt-2 h-1 bg-black/10");
        const fill = el("div", "h-1 w-0 bg-black transition-[width] duration-200");
        bar.append(fill);
        const status = el("p", "mt-1.5 text-xs text-black/60", "…");
        li.append(top, bar, status);
        list.append(li);
        return {
            cancel,
            progress: (p) => (fill.style.width = `${Math.min(100, Math.round(p * 100))}%`),
            status: (text, kind) => {
                status.textContent = text;
                status.className = "mt-1.5 text-xs " + (kind === "error" ? "text-red-700" : kind === "done" ? "text-green-800" : "text-black/60");
                if (kind === "done") fill.className = "h-1 bg-green-600";
                if (kind === "error") fill.className = "h-1 bg-red-500";
                if (kind) cancel.remove();
            },
        };
    };

    const api = async (method, path, body, type) => {
        const r = await fetch(cfg.base + path, {
            method,
            body,
            headers: { accept: "application/json", ...(type ? { "content-type": type } : {}) },
            credentials: "same-origin",
        });
        if (!r.ok) {
            const j = await r.json().catch(() => null);
            throw new Error(j?.message || `HTTP ${r.status}`);
        }
        return r.status === 204 ? null : r.json();
    };

    /** One part, with progress; retried a few times (a dropped connection shouldn't lose a large upload). */
    const put_part = (job, url, blob, on_progress) =>
        new Promise((resolve, reject) => {
            let attempt = 0;
            const go = () => {
                const xhr = new XMLHttpRequest();
                job.xhr = xhr;
                xhr.open("PUT", url);
                xhr.setRequestHeader("accept", "application/json");
                xhr.setRequestHeader("content-type", "application/octet-stream");
                xhr.upload.onprogress = (e) => on_progress(e.loaded);
                xhr.onload = () => {
                    if (xhr.status >= 200 && xhr.status < 300) return resolve();
                    let message = `HTTP ${xhr.status}`;
                    try {
                        message = JSON.parse(xhr.responseText).message || message;
                    } catch {}
                    // 4xx won't get better by trying again.
                    if (xhr.status >= 500 && attempt++ < 3) return setTimeout(go, 1000 * attempt);
                    reject(new Error(message));
                };
                xhr.onerror = () => (attempt++ < 3 && !job.cancelled ? setTimeout(go, 1000 * attempt) : reject(new Error(T.failed)));
                xhr.onabort = () => reject(new Error("cancelled"));
                xhr.send(blob);
            };
            go();
        });

    const upload = async (job) => {
        const { file, ui } = job;
        if (cfg.max_file_bytes && file.size > cfg.max_file_bytes) throw new Error(T.too_large);
        if (!file.size && !cfg.public_key) throw new Error(T.empty);
        ui.status(cfg.public_key ? T.encrypting : T.sending);

        const started = await api("POST", "/skrar", JSON.stringify({ name: file.name, size: file.size, type: file.type, part_size: cfg.part_size }), "application/json");
        job.id = started.id;
        const part_size = started.part_size;

        let stream = file.stream();
        if (cfg.public_key) {
            openpgp ??= await import("/public/static/vendor/openpgp.min.mjs");
            key ??= await openpgp.readKey({ armoredKey: cfg.public_key });
            stream = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: stream }), encryptionKeys: key, format: "binary" });
        }

        // Encrypted, the total isn't known up front; the plain size is close enough for a progress bar.
        const total = Math.max(1, file.size);
        let done_bytes = 0;
        let n = 0;
        let parts = [];
        let buffered = 0;
        const send = async () => {
            if (job.cancelled) throw new Error("cancelled");
            const blob = new Blob(parts);
            parts = [];
            buffered = 0;
            const before = done_bytes;
            await put_part(job, `${cfg.base}/skrar/${job.id}/${++n}`, blob, (loaded) => ui.progress(Math.min(0.99, (before + loaded) / total)));
            done_bytes += blob.size;
        };

        const reader = stream.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            let chunk = value;
            while (chunk.length) {
                const take = Math.min(part_size - buffered, chunk.length);
                parts.push(chunk.subarray(0, take));
                buffered += take;
                chunk = chunk.subarray(take);
                if (buffered === part_size) await send();
            }
        }
        if (buffered || n === 0) await send();

        await api("POST", `/skrar/${job.id}/lokid`);
        ui.progress(1);
        // Not the stored size: encrypted, it isn't the file's own.
        ui.status(T.done, "done");
    };

    const run = async () => {
        if (running) return;
        running = true;
        while (queue.length) {
            const job = queue.shift();
            try {
                await upload(job);
            } catch (err) {
                if (job.id) api("DELETE", `/skrar/${job.id}`).catch(() => undefined);
                if (remaining !== null) remaining++, sync();
                job.ui.status(err.message === "cancelled" ? T.cancel : `${T.failed}: ${err.message}`, "error");
            }
        }
        running = false;
    };

    /** The drop zone goes away once the link can't take more. */
    const sync = () => {
        drop.hidden = remaining !== null && remaining <= 0;
        if (remaining === 1) input.removeAttribute("multiple");
    };

    const add = (files) => {
        for (const file of files) {
            if (remaining !== null) {
                if (remaining <= 0) break;
                remaining--;
            }
            const job = { file, ui: row(file), cancelled: false, id: null, xhr: null };
            job.ui.cancel.addEventListener("click", () => {
                job.cancelled = true;
                job.xhr?.abort();
                const i = queue.indexOf(job);
                if (i >= 0) {
                    queue.splice(i, 1);
                    if (remaining !== null) remaining++, sync();
                    job.ui.status(T.cancel, "error");
                }
            });
            queue.push(job);
        }
        sync();
        run();
    };

    input.addEventListener("change", () => {
        add([...input.files]);
        input.value = "";
    });
    for (const type of ["dragenter", "dragover"]) {
        drop.addEventListener(type, (e) => {
            e.preventDefault();
            drop.dataset.over = "";
        });
    }
    for (const type of ["dragleave", "drop"]) drop.addEventListener(type, () => delete drop.dataset.over);
    drop.addEventListener("drop", (e) => {
        e.preventDefault();
        add([...e.dataTransfer.files]);
    });
    // Leaving mid-upload loses it.
    window.addEventListener("beforeunload", (e) => {
        if (running) e.preventDefault();
    });
})();
