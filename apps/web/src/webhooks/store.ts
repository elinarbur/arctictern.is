import { db, is_id, new_id, Prisma } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";
import { DEFAULT_RESPONSE, type ResponseConfig } from "@/src/webhooks/response";
import { randomBytes } from "crypto";
import { EventEmitter } from "events";

/**
 * Webhook explorer data: endpoints (each with a public /hook/<token> URL, an on/off switch and a configurable
 * response) and the requests they received. Postgres via Prisma, or in-memory sample data outside production
 * without a database (same rule as payments).
 *
 * New requests are also published on an in-process event bus, which the portal's SSE streams subscribe to.
 * That means live updates only reach viewers connected to the same instance that received the request; fine
 * for a single container, and the page still shows everything on reload.
 */

/** Requests kept per endpoint; older ones are pruned as new ones arrive. */
export const KEEP_REQUESTS = 200;

export type EndpointRecord = {
    id: string;
    token: string;
    name: string | null;
    created_at: Date;
    enabled: boolean;
    response: ResponseConfig;
};

export type RequestRecord = {
    id: string;
    endpoint_id: string;
    method: string;
    url: string;
    http_version: string;
    headers: [string, string][];
    body: Buffer;
    ip: string | null;
    received_at: Date;
    response_status: number | null;
};

export type NewRequest = Omit<RequestRecord, "id" | "endpoint_id" | "received_at">;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const new_token = () => Array.from(randomBytes(24), (b) => ALPHABET[b % ALPHABET.length]).join("");
export const TOKEN = /^[A-Za-z0-9]{24}$/;

type EndpointRow = Prisma.WebhookEndpointGetPayload<object>;

const from_endpoint_row = (r: EndpointRow): EndpointRecord => ({
    id: r.id,
    token: r.token,
    name: r.name,
    created_at: r.created_at,
    enabled: r.enabled,
    response: {
        status: r.response_status,
        headers: r.response_headers as [string, string][],
        body: r.response_body,
        delay_ms: r.response_delay_ms,
    },
});

const to_endpoint_columns = (c: ResponseConfig) => ({
    response_status: c.status,
    response_headers: c.headers as Prisma.InputJsonValue,
    response_body: c.body,
    response_delay_ms: c.delay_ms,
});

// ---- Live updates ----------------------------------------------------------------------------------

const bus = new EventEmitter();
bus.setMaxListeners(0);

export const subscribe = (endpoint_id: string, fn: (r: RequestRecord) => void) => {
    bus.on(endpoint_id, fn);
    return () => bus.off(endpoint_id, fn);
};

// ---- Sample data ---------------------------------------------------------------------------------

const demo = (() => {
    let data: { endpoints: EndpointRecord[]; requests: RequestRecord[] } | null = null;

    const seed = () => {
        const now = Date.now();
        const ep = (name: string, minutes: number, extra: Partial<EndpointRecord> = {}): EndpointRecord => ({
            id: new_id("webhook_endpoint"),
            token: new_token(),
            name,
            created_at: new Date(now - minutes * 60_000),
            enabled: true,
            response: { ...DEFAULT_RESPONSE },
            ...extra,
        });
        const endpoints = [
            ep("Verifone tilkynningar", 3 * 24 * 60, {
                response: { status: 202, headers: [["X-Handled-By", "arctictern"]], body: '{\n  "received": true\n}\n', delay_ms: 0 },
            }),
            ep("GitHub prófun", 90),
            ep("Gamla Stripe slóðin", 40 * 24 * 60, { enabled: false }),
        ];

        const req = (e: EndpointRecord, minutes: number, method: string, url: string, headers: [string, string][], body: string): RequestRecord => ({
            id: new_id("webhook_request"),
            endpoint_id: e.id,
            method,
            url: `/hook/${e.token}${url}`,
            http_version: "1.1",
            headers: [["Host", "arctictern.is"], ...headers, ["Content-Length", String(Buffer.byteLength(body))]],
            body: Buffer.from(body),
            ip: "203.0.113.24",
            received_at: new Date(now - minutes * 60_000),
            response_status: e.response.status,
        });

        const [verifone, github, stripe] = endpoints;
        const requests = [
            req(verifone, 2 * 24 * 60, "POST", "", [
                ["User-Agent", "Verifone-Notifications/2.1"],
                ["Content-Type", "application/json"],
                ["X-Vfi-Signature", "t=1764240000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd"],
            ], JSON.stringify({ eventType: "TRANSACTION_AUTHORIZED", transactionId: "3e5baa3a-cdcd-4b0a-b23d-9b4c0528ca62", amount: 129000, currency: "ISK", merchantReference: "AT-2026-118", threeDSecure: { eci: "05", version: "2.2.0" } })),
            req(verifone, 26 * 60, "POST", "?retry=1", [
                ["User-Agent", "Verifone-Notifications/2.1"],
                ["Content-Type", "application/x-www-form-urlencoded"],
            ], "event=refund&transaction_id=3e5baa3a&amount=129000&currency=ISK"),
            req(github, 12, "POST", "/push", [
                ["User-Agent", "GitHub-Hookshot/0e3f1a2"],
                ["Content-Type", "application/json"],
                ["X-GitHub-Event", "push"],
                ["X-GitHub-Delivery", "72d3162e-cc78-11e3-81ab-4c9367dc0958"],
            ], JSON.stringify({ ref: "refs/heads/main", before: "f248c31", after: "80997e2", pusher: { name: "kria" }, commits: [{ id: "80997e2", message: "feat: payment links (frontend)" }] })),
            req(github, 4, "GET", "/health?verbose=true&from=uptime", [["User-Agent", "curl/8.11.1"], ["Accept", "*/*"]], ""),
            req(stripe, 35 * 24 * 60, "POST", "", [
                ["User-Agent", "Stripe/1.0 (+https://stripe.com/docs/webhooks)"],
                ["Content-Type", "application/json; charset=utf-8"],
                ["Stripe-Signature", "t=1761000000,v1=0f6e8b3c"],
            ], JSON.stringify({ id: "evt_1", type: "invoice.paid", data: { object: { amount_paid: 4990, currency: "eur" } } })),
        ];
        data = { endpoints, requests };
    };

    return {
        get: () => {
            if (!data) seed();
            return data!;
        },
    };
})();

// ---- Endpoints -------------------------------------------------------------------------------------

export const list_endpoints = async () => {
    if (demo_mode()) {
        const { endpoints, requests } = demo.get();
        return endpoints
            .map((e) => {
                const mine = requests.filter((r) => r.endpoint_id === e.id);
                const last = mine.reduce<Date | null>((m, r) => (!m || r.received_at > m ? r.received_at : m), null);
                return { ...e, request_count: mine.length, last_request_at: last };
            })
            .sort((a, b) => +b.created_at - +a.created_at);
    }

    const rows = await db().webhookEndpoint.findMany({
        orderBy: { created_at: "desc" },
        include: { _count: { select: { requests: true } } },
    });
    const last = await db().webhookRequest.groupBy({ by: ["endpoint_id"], _max: { received_at: true } });
    const last_by = new Map(last.map((l) => [l.endpoint_id, l._max.received_at]));
    return rows.map(({ _count, ...e }) => ({ ...from_endpoint_row(e), request_count: _count.requests, last_request_at: last_by.get(e.id) ?? null }));
};

export const get_endpoint = async (id: string): Promise<EndpointRecord | null> => {
    if (!is_id(id, "webhook_endpoint")) return null;
    if (demo_mode()) return demo.get().endpoints.find((e) => e.id === id) ?? null;
    const row = await db().webhookEndpoint.findUnique({ where: { id } });
    return row ? from_endpoint_row(row) : null;
};

export const get_endpoint_by_token = async (token: string): Promise<EndpointRecord | null> => {
    if (!TOKEN.test(token)) return null;
    if (demo_mode()) return demo.get().endpoints.find((e) => e.token === token) ?? null;
    const row = await db().webhookEndpoint.findUnique({ where: { token } });
    return row ? from_endpoint_row(row) : null;
};

export const create_endpoint = async (name: string | null): Promise<EndpointRecord> => {
    const token = new_token();
    if (demo_mode()) {
        const row: EndpointRecord = { id: new_id("webhook_endpoint"), token, name, created_at: new Date(), enabled: true, response: { ...DEFAULT_RESPONSE } };
        demo.get().endpoints.push(row);
        return row;
    }
    return from_endpoint_row(await db().webhookEndpoint.create({ data: { id: new_id("webhook_endpoint"), token, name, ...to_endpoint_columns(DEFAULT_RESPONSE) } }));
};

/** Turn the URL on or off, and/or change what it answers with. */
export const update_endpoint = async (id: string, patch: { enabled?: boolean; response?: ResponseConfig }) => {
    if (demo_mode()) {
        const e = demo.get().endpoints.find((x) => x.id === id);
        if (!e) return;
        if (patch.enabled !== undefined) e.enabled = patch.enabled;
        if (patch.response) e.response = { ...patch.response };
        return;
    }
    await db().webhookEndpoint.update({
        where: { id },
        data: {
            ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
            ...(patch.response ? to_endpoint_columns(patch.response) : {}),
        },
    });
};

export const delete_endpoint = async (id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.endpoints = d.endpoints.filter((e) => e.id !== id);
        d.requests = d.requests.filter((r) => r.endpoint_id !== id);
        return;
    }
    await db().webhookEndpoint.delete({ where: { id } });
};

// ---- Requests -------------------------------------------------------------------------------------

const from_row = (r: Prisma.WebhookRequestGetPayload<object>): RequestRecord => ({
    ...r,
    headers: r.headers as [string, string][],
    body: Buffer.from(r.body),
});

/** Newest first. */
export const list_requests = async (endpoint_id: string, limit = KEEP_REQUESTS): Promise<RequestRecord[]> => {
    if (demo_mode()) {
        return demo
            .get()
            .requests.filter((r) => r.endpoint_id === endpoint_id)
            .sort((a, b) => +b.received_at - +a.received_at)
            .slice(0, limit);
    }
    const rows = await db().webhookRequest.findMany({ where: { endpoint_id }, orderBy: { received_at: "desc" }, take: limit });
    return rows.map(from_row);
};

export const get_request = async (endpoint_id: string, id: string): Promise<RequestRecord | null> => {
    if (!is_id(id, "webhook_request")) return null;
    if (demo_mode()) return demo.get().requests.find((r) => r.id === id && r.endpoint_id === endpoint_id) ?? null;
    const row = await db().webhookRequest.findFirst({ where: { id, endpoint_id } });
    return row ? from_row(row) : null;
};

/** Stores a received request, prunes beyond KEEP_REQUESTS, and tells any live viewers. */
export const record_request = async (endpoint_id: string, input: NewRequest): Promise<RequestRecord> => {
    let saved: RequestRecord;

    if (demo_mode()) {
        const d = demo.get();
        saved = { id: new_id("webhook_request"), endpoint_id, received_at: new Date(), ...input };
        d.requests.push(saved);
        const mine = d.requests.filter((r) => r.endpoint_id === endpoint_id).sort((a, b) => +b.received_at - +a.received_at);
        const drop = new Set(mine.slice(KEEP_REQUESTS).map((r) => r.id));
        if (drop.size) d.requests = d.requests.filter((r) => !drop.has(r.id));
    } else {
        const row = await db().webhookRequest.create({
            data: { id: new_id("webhook_request"), endpoint_id, ...input, headers: input.headers as Prisma.InputJsonValue, body: new Uint8Array(input.body) },
        });
        saved = from_row(row);
        const old = await db().webhookRequest.findMany({
            where: { endpoint_id },
            orderBy: { received_at: "desc" },
            skip: KEEP_REQUESTS,
            select: { id: true },
        });
        if (old.length) await db().webhookRequest.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
    }

    bus.emit(endpoint_id, saved);
    return saved;
};

export const clear_requests = async (endpoint_id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.requests = d.requests.filter((r) => r.endpoint_id !== endpoint_id);
        return;
    }
    await db().webhookRequest.deleteMany({ where: { endpoint_id } });
};
