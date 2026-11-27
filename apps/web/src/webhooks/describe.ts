import type { RequestRecord } from "@/src/webhooks/store";

/**
 * Turns a stored request into what the request view shows: request line, headers, query parameters and a body
 * decoded by its content type (JSON pretty-printed and highlighted, form fields, multipart parts, text, or a hex
 * dump). Anything returned as `*_html` is already escaped and safe to output unescaped.
 */

const TEXT_LIMIT = 64 * 1024;
const HEX_LIMIT = 2 * 1024;

const escape_html = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const utf8 = (buf: Buffer) => {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
        return null;
    }
};

/** Printable text: valid UTF-8 without control characters other than whitespace. */
const as_text = (buf: Buffer) => {
    const s = utf8(buf);
    return s !== null && !/[\u0000-\u0008\u000e-\u001f\u007f]/.test(s) ? s : null;
};

/** JSON with keys, strings, numbers and literals wrapped in spans for colouring. */
export const highlight_json = (json: string) => {
    const token = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let out = "";
    let last = 0;
    for (const m of json.matchAll(token)) {
        out += escape_html(json.slice(last, m.index));
        const [whole, str, colon, literal] = m;
        if (str) out += `<span class="${colon ? "text-black font-medium" : "text-green-800"}">${escape_html(str)}</span>${colon ? escape_html(colon) : ""}`;
        else if (literal) out += `<span class="text-red-700">${literal}</span>`;
        else out += `<span class="text-blue-700">${escape_html(whole)}</span>`;
        last = m.index! + whole.length;
    }
    return out + escape_html(json.slice(last));
};

/** Classic hex dump: offset, 16 bytes in hex, and their printable ASCII. */
const hex_dump = (buf: Buffer) =>
    Array.from({ length: Math.ceil(Math.min(buf.length, HEX_LIMIT) / 16) }, (_, i) => {
        const row = buf.subarray(i * 16, Math.min(i * 16 + 16, HEX_LIMIT));
        const hex = [...row].map((b) => b.toString(16).padStart(2, "0")).join(" ");
        const ascii = [...row].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".")).join("");
        return `${(i * 16).toString(16).padStart(8, "0")}  ${hex.padEnd(47)}  |${ascii}|`;
    }).join("\n");

const header = (headers: [string, string][], name: string) => headers.find(([k]) => k.toLowerCase() === name)?.[1] ?? null;

/** "multipart/form-data; boundary=x" -> { type: "multipart/form-data", params: { boundary: "x" } } */
const parse_content_type = (value: string | null) => {
    if (!value) return { type: "", params: {} as Record<string, string> };
    const [type, ...rest] = value.split(";");
    const params: Record<string, string> = {};
    for (const p of rest) {
        const [k, ...v] = p.split("=");
        if (k && v.length) params[k.trim().toLowerCase()] = v.join("=").trim().replace(/^"(.*)"$/, "$1");
    }
    return { type: type.trim().toLowerCase(), params };
};

export type BodyView =
    | { kind: "empty" }
    | { kind: "json"; html: string }
    | { kind: "form"; fields: [string, string][] }
    | { kind: "multipart"; parts: { name: string | null; filename: string | null; content_type: string | null; size: number; text: string | null }[] }
    | { kind: "text"; text: string; truncated: boolean }
    | { kind: "binary"; hex: string; truncated: boolean };

const parse_multipart = (body: Buffer, boundary: string) => {
    const delimiter = Buffer.from(`--${boundary}`);
    const parts: Buffer[] = [];
    let pos = body.indexOf(delimiter);
    while (pos !== -1) {
        const start = pos + delimiter.length;
        if (body.subarray(start, start + 2).toString() === "--") break; // closing delimiter
        const next = body.indexOf(delimiter, start);
        if (next === -1) break;
        parts.push(body.subarray(start + 2, next - 2)); // drop the CRLF after the delimiter and before the next
        pos = next;
    }

    return parts.map((part) => {
        const split = part.indexOf("\r\n\r\n");
        const head = split === -1 ? "" : part.subarray(0, split).toString("utf8");
        const content = split === -1 ? part : part.subarray(split + 4);
        const lines = head.split("\r\n");
        const get = (n: string) => lines.find((l) => l.toLowerCase().startsWith(`${n}:`))?.slice(n.length + 1).trim() ?? null;
        const disposition = parse_content_type(get("content-disposition"));
        const text = as_text(content);
        return {
            name: disposition.params.name ?? null,
            filename: disposition.params.filename ?? null,
            content_type: get("content-type"),
            size: content.length,
            text: text !== null ? text.slice(0, TEXT_LIMIT) : null,
        };
    });
};

const describe_body = (body: Buffer, content_type: string | null): BodyView => {
    if (!body.length) return { kind: "empty" };
    const ct = parse_content_type(content_type);
    const text = as_text(body);

    if (text !== null && (ct.type === "application/json" || ct.type.endsWith("+json") || /^\s*[[{]/.test(text))) {
        try {
            return { kind: "json", html: highlight_json(JSON.stringify(JSON.parse(text), null, 2)) };
        } catch {
            // not actually JSON: fall through to text
        }
    }

    if (text !== null && ct.type === "application/x-www-form-urlencoded") {
        return { kind: "form", fields: [...new URLSearchParams(text).entries()] };
    }

    if (ct.type === "multipart/form-data" && ct.params.boundary) {
        const parts = parse_multipart(body, ct.params.boundary);
        if (parts.length) return { kind: "multipart", parts };
    }

    if (text !== null) return { kind: "text", text: text.slice(0, TEXT_LIMIT), truncated: text.length > TEXT_LIMIT };
    return { kind: "binary", hex: hex_dump(body), truncated: body.length > HEX_LIMIT };
};

export const describe_request = (r: RequestRecord) => {
    const content_type = header(r.headers, "content-type");
    const q = r.url.indexOf("?");
    const raw = as_text(r.body);

    return {
        id: r.id,
        endpoint_id: r.endpoint_id,
        response_status: r.response_status,
        method: r.method,
        url: r.url,
        path: q === -1 ? r.url : r.url.slice(0, q),
        // What came after /hook/<token> (the same for every request to an endpoint), e.g. "/events" or "/".
        subpath: (q === -1 ? r.url : r.url.slice(0, q)).replace(/^\/hook\/[A-Za-z0-9]{24}/, "") || "/",
        query: q === -1 ? [] : [...new URLSearchParams(r.url.slice(q + 1)).entries()],
        request_line: `${r.method} ${r.url} HTTP/${r.http_version}`,
        headers: r.headers,
        content_type,
        size: r.body.length,
        ip: r.ip,
        received_at: r.received_at,
        body: describe_body(r.body, content_type),
        // The body as it arrived, when it's text (for the "raw" view).
        raw: raw !== null ? raw.slice(0, TEXT_LIMIT) : null,
    };
};

export type RequestView = ReturnType<typeof describe_request>;

/** "1.2 KB" etc. */
export const format_size = (bytes: number) =>
    bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
