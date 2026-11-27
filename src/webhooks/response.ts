import { STATUS_CODES } from "http";

/**
 * Custom responses for webhook URLs: what may be configured, and what is always added. Used both when saving
 * the form (validate_response) and when answering a request (build_response).
 */

export type ResponseConfig = {
    status: number;
    headers: [string, string][];
    body: string;
    delay_ms: number;
};

export const DEFAULT_RESPONSE: ResponseConfig = { status: 200, headers: [], body: "OK\n", delay_ms: 0 };

export const LIMITS = { headers: 20, header_value: 2000, body: 64 * 1024, delay_ms: 10_000 };

/** Common codes for the status picker; any 200-599 is accepted. */
export const COMMON_STATUSES = [200, 201, 202, 204, 301, 302, 304, 400, 401, 403, 404, 405, 409, 410, 422, 429, 500, 502, 503, 504];

export const reason = (status: number) => STATUS_CODES[status] ?? "";

/**
 * Headers that can't be configured:
 *   - framing / connection headers, which Node sets from the actual body and connection;
 *   - Set-Cookie, since hook URLs are on the site's own domain and could otherwise plant cookies for it;
 *   - X-Request-Id, which is ours.
 */
const FORBIDDEN = new Set([
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "upgrade",
    "trailer",
    "te",
    "proxy-connection",
    "set-cookie",
    "x-request-id",
]);

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export type ResponseErrors = Partial<Record<"status" | "headers" | "body" | "delay_ms", string>>;

/** Turns the submitted form into a config, or reports which fields are wrong (as error keys). */
export const validate_response = (input: { status: string; names: string[]; values: string[]; body: string; delay_ms: string }) => {
    const errors: Record<string, "status" | "header_name" | "header_value" | "header_forbidden" | "too_many" | "body" | "delay"> = {};

    const status = Number(input.status);
    if (!Number.isInteger(status) || status < 200 || status > 599) errors.status = "status";

    const headers: [string, string][] = [];
    input.names.forEach((raw_name, i) => {
        const name = raw_name.trim();
        const value = (input.values[i] ?? "").trim();
        if (!name && !value) return; // empty row
        if (!TOKEN.test(name)) errors.headers ??= "header_name";
        else if (FORBIDDEN.has(name.toLowerCase())) errors.headers ??= "header_forbidden";
        else if (/[\r\n\0]/.test(value) || value.length > LIMITS.header_value) errors.headers ??= "header_value";
        else headers.push([name, value]);
    });
    if (headers.length > LIMITS.headers) errors.headers = "too_many";

    const body = input.body.replace(/\r\n/g, "\n");
    if (Buffer.byteLength(body) > LIMITS.body) errors.body = "body";

    const delay_ms = input.delay_ms.trim() ? Number(input.delay_ms) : 0;
    if (!Number.isInteger(delay_ms) || delay_ms < 0 || delay_ms > LIMITS.delay_ms) errors.delay_ms = "delay";

    return Object.keys(errors).length
        ? { ok: false as const, errors }
        : { ok: true as const, config: { status, headers, body, delay_ms } satisfies ResponseConfig };
};

/** Content-Type to use when none is configured: JSON if the body parses as JSON, else plain text. */
export const default_content_type = (body: string) => {
    if (!body) return null;
    try {
        JSON.parse(body);
        return "application/json; charset=utf-8";
    } catch {
        return "text/plain; charset=utf-8";
    }
};

/** Statuses that never carry a body. */
export const has_body = (status: number, method: string) => method !== "HEAD" && status !== 204 && status !== 304;

/**
 * The headers actually sent: CORS defaults, then the configured ones (which can override the CORS ones), then
 * the ones that are always set. `Content-Security-Policy: sandbox` makes browsers treat anything served from a
 * hook URL as a sandboxed, script-less document on an opaque origin, so a configured HTML body can't act as
 * the site itself; it's sent alongside any configured CSP (browsers apply every CSP they get).
 */
export const build_headers = (config: ResponseConfig, request: { id: string; method: string; acrh: string | null }) => {
    const out = new Map<string, { name: string; values: string[] }>();
    const set = (name: string, value: string) => out.set(name.toLowerCase(), { name, values: [value] });
    const add = (name: string, value: string) => {
        const existing = out.get(name.toLowerCase());
        if (existing) existing.values.push(value);
        else set(name, value);
    };

    set("Access-Control-Allow-Origin", "*");
    set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
    set("Access-Control-Allow-Headers", request.acrh ?? "*");
    set("Access-Control-Expose-Headers", "X-Request-Id");
    set("Cache-Control", "no-store");

    const configured = new Set<string>();
    for (const [name, value] of config.headers) {
        const key = name.toLowerCase();
        // The first configured value replaces a default; repeats of the same name are all sent.
        if (configured.has(key)) add(name, value);
        else set(name, value);
        configured.add(key);
    }

    if (!configured.has("content-type") && has_body(config.status, request.method)) {
        const ct = default_content_type(config.body);
        if (ct) set("Content-Type", ct);
    }

    add("Content-Security-Policy", "sandbox");
    set("X-Content-Type-Options", "nosniff");
    set("X-Request-Id", request.id);

    return [...out.values()];
};
