import "@/src/env";
import { to_major } from "@/src/billing/money";
import { get_payday_settings, payday_secret, settings_version } from "@/src/settings/store";
import { iso_date, type CustomerRecord, type InvoiceRecord } from "@/src/billing/types";

/**
 * Payday (Visma) API client: where invoices are booked (accounts receivable). Reference: https://apidoc.payday.is
 * (a Postman collection). Everything here maps our records onto Payday's field names; nothing else in the app
 * talks to Payday directly.
 *
 * The connection is set in Bakvinnsla (Stillingar -> Payday, src/settings/store.ts): client id and secret from the
 * company settings page in Payday ("applications"), the API URL (https://api.payday.is, or the sandbox
 * https://api.test.payday.is), and the payment type card payments on /greida/reikningur are recorded with.
 *
 * Not connected: invoices are numbered locally (provisional "B-" numbers) instead.
 */

const API_VERSION = "alpha";
export const PAYDAY_URLS = { production: "https://api.payday.is", sandbox: "https://api.test.payday.is" };

export type PaydayConfig = {
    client_id: string;
    client_secret: string;
    api_url: string;
    card_payment_type_id: string;
};

let config_cache: { version: number; at: number; config: PaydayConfig | null } | null = null;

/** The connection saved in Bakvinnsla, or null (none, or its secret can't be decrypted). Cached until settings change. */
export const payday_config = async (): Promise<PaydayConfig | null> => {
    if (config_cache && config_cache.version === settings_version() && Date.now() - config_cache.at < 60_000) return config_cache.config;

    let config: PaydayConfig | null = null;
    const saved = await get_payday_settings();
    const secret = saved ? payday_secret(saved) : null;
    if (saved && secret) {
        config = {
            client_id: saved.client_id,
            client_secret: secret,
            api_url: saved.api_url.replace(/\/+$/, ""),
            card_payment_type_id: saved.card_payment_type_id ?? "",
        };
    }
    config_cache = { version: settings_version(), at: Date.now(), config };
    return config;
};

export const payday_configured = async () => !!(await payday_config());

export class PaydayError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly body: unknown,
    ) {
        super(message);
    }
}

// ---- Transport ------------------------------------------------------------------------------------

/** Bearer tokens per connection, so a changed client id/secret or URL signs in again. */
const tokens = new Map<string, { value: string; expires: number }>();
const token_key = (c: PaydayConfig) => `${c.api_url} ${c.client_id} ${c.client_secret}`;

/** Bearer tokens last 24 hours (expiresIn: 86400); get a new one a while before that. */
const access_token = async (c: PaydayConfig) => {
    const cached = tokens.get(token_key(c));
    if (cached && cached.expires > Date.now()) return cached.value;
    const res = await fetch(`${c.api_url}/auth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Api-Version": API_VERSION },
        body: JSON.stringify({ clientId: c.client_id, clientSecret: c.client_secret }),
        signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as { accessToken?: string; expiresIn?: number } | null;
    if (!res.ok || !body?.accessToken) throw new PaydayError(`Payday sign-in failed (HTTP ${res.status})`, res.status, body);
    tokens.set(token_key(c), { value: body.accessToken, expires: Date.now() + ((body.expiresIn ?? 86400) - 3600) * 1000 });
    return body.accessToken;
};

/** Payday errors look like { message, errors: [...] } or the error code table on the docs' front page. */
const error_text = (body: unknown, status: number) => {
    if (body && typeof body === "object") {
        const b = body as Record<string, unknown>;
        const parts = [b.message, b.error, b.code, Array.isArray(b.errors) ? JSON.stringify(b.errors) : null].filter(Boolean);
        if (parts.length) return `Payday: ${parts.join(" · ")} (HTTP ${status})`;
    }
    return `Payday: HTTP ${status}`;
};

const request = async <T>(method: string, path: string, body?: unknown, accept = "application/json", config?: PaydayConfig | null): Promise<T> => {
    const c = config ?? (await payday_config());
    if (!c) throw new PaydayError("Payday is not connected", 0, null);
    const send = async () =>
        fetch(`${c.api_url}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${await access_token(c)}`,
                "Api-Version": API_VERSION,
                Accept: accept,
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });

    let res = await send();
    if (res.status === 401) {
        // Token revoked or expired early: sign in again once.
        tokens.delete(token_key(c));
        res = await send();
    }
    if (accept !== "application/json") {
        if (!res.ok) throw new PaydayError(error_text(null, res.status), res.status, null);
        return res as T;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new PaydayError(error_text(data, res.status), res.status, data);
    return data as T;
};

// ---- Mapping --------------------------------------------------------------------------------------

/** Payday stores the country as a name ("Ísland" in its examples), not a code. */
const country_name = (code: string, language: string) => new Intl.DisplayNames([language === "en" ? "en" : "is"], { type: "region" }).of(code) ?? code;

/** Our customer -> Payday's customer body (POST /customers, PUT /customers/:id). */
export const payday_customer = (c: CustomerRecord, contact_name?: string | null) => ({
    // With an ssn, Payday looks the name and address up at Registers Iceland and ignores `name`.
    ...(c.kennitala ? { ssn: c.kennitala } : {}),
    name: c.name,
    language: c.language,
    address: c.address ?? undefined,
    zipCode: c.zip_code ?? undefined,
    city: c.city ?? undefined,
    country: country_name(c.country, c.language),
    email: c.email ?? undefined,
    contact: contact_name ?? undefined,
    comment: c.notes ?? undefined,
    phone: c.phone ?? undefined,
    sendElectronicInvoices: c.send_electronic_invoices,
    finalDueDateDefaultDaysAfter: c.final_due_days,
});

/** Our invoice -> Payday's invoice body (POST /invoices). Amounts go in major units (Payday uses decimals). */
export const payday_invoice = (i: InvoiceRecord, customer_payday_id: string, payor_payday_id: string | null) => ({
    customer: { id: customer_payday_id },
    ...(payor_payday_id ? { payor: { id: payor_payday_id } } : {}),
    description: i.description?.slice(0, 1024) ?? undefined,
    reference: i.reference ?? undefined,
    invoiceDate: iso_date(i.invoice_date),
    dueDate: iso_date(i.due_date),
    finalDueDate: iso_date(i.final_due_date),
    currencyCode: i.currency,
    createClaim: i.create_claim,
    sendEmail: i.send_email,
    lines: i.lines.map((l) => ({
        description: l.description,
        comment: l.comment ?? undefined,
        quantity: l.quantity,
        unitPriceExcludingVat: to_major(l.unit_price, i.currency),
        vatPercentage: l.vat_percent,
        discountPercentage: l.discount_percent,
        sku: l.sku ?? undefined,
    })),
});

// ---- Calls ----------------------------------------------------------------------------------------

type PaydayCustomer = { id: string; ssn: string | null; name: string };
type PaydayInvoice = { id: string; number: number; status: string };
export type PaydayPaymentType = { id: string; title: string; description: string | null };

/**
 * The customer's Payday id: the one we stored, or an existing Payday customer with the same kennitala, or a new
 * one. The caller saves the id on our customer.
 */
export const ensure_customer = async (c: CustomerRecord, contact_name?: string | null) => {
    if (c.payday_id) {
        await request("PUT", `/customers/${encodeURIComponent(c.payday_id)}`, payday_customer(c, contact_name));
        return c.payday_id;
    }
    if (c.kennitala) {
        const found = await request<{ customers?: PaydayCustomer[] } | PaydayCustomer[]>(
            "GET",
            `/customers/search/?query=${encodeURIComponent(c.kennitala)}`,
        );
        const list = Array.isArray(found) ? found : (found?.customers ?? []);
        const match = list.find((p) => p.ssn === c.kennitala);
        if (match) return match.id;
    }
    const created = await request<PaydayCustomer>("POST", "/customers", payday_customer(c, contact_name));
    return created.id;
};

/** Books the invoice in Payday (it's created as SENT) and returns Payday's id and number. */
export const create_invoice = (i: InvoiceRecord, customer_payday_id: string, payor_payday_id: string | null) =>
    request<PaydayInvoice>("POST", "/invoices", payday_invoice(i, customer_payday_id, payor_payday_id));

export const mark_invoice_paid = (payday_id: string, paid_date: Date, payment_type_id: string) =>
    request<PaydayInvoice>("PUT", `/invoices/${encodeURIComponent(payday_id)}`, {
        status: "PAID",
        paidDate: iso_date(paid_date),
        paymentType: payment_type_id,
    });

export const cancel_invoice = (payday_id: string, date: Date) =>
    request<PaydayInvoice>("PUT", `/invoices/${encodeURIComponent(payday_id)}`, { status: "CANCELLED", cancelledDate: iso_date(date) });

/** The invoice PDF as Payday renders it (a fetch Response, streamed through to the browser). */
export const invoice_pdf = (payday_id: string) => request<Response>("GET", `/invoices/${encodeURIComponent(payday_id)}/pdf`, undefined, "application/pdf");

let payment_types_cache: { key: string; at: number; types: PaydayPaymentType[] } | null = null;

/** Payday's payment types (bank accounts payments land in), cached for ten minutes per connection. */
export const payment_types = async (config?: PaydayConfig | null) => {
    const c = config ?? (await payday_config());
    if (!c) throw new PaydayError("Payday is not connected", 0, null);
    if (payment_types_cache?.key === token_key(c) && Date.now() - payment_types_cache.at < 600_000) return payment_types_cache.types;
    const types = await request<PaydayPaymentType[]>("GET", "/sales/paymenttypes", undefined, "application/json", c);
    payment_types_cache = { key: token_key(c), at: Date.now(), types };
    return types;
};

/** Checks a connection by fetching the company it belongs to. */
export const company = (config?: PaydayConfig | null) =>
    request<{ name?: string; ssn?: string }>("GET", "/companies/me", undefined, "application/json", config);
