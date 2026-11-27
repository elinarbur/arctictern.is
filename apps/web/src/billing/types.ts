import type { Currency } from "@/src/payments/types";

export type CustomerRecord = {
    id: string;
    number: number;
    name: string;
    kennitala: string | null;
    vat_number: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    zip_code: string | null;
    city: string | null;
    country: string;
    language: string;
    parent_id: string | null;
    due_days: number;
    final_due_days: number;
    currency: Currency;
    create_claim: boolean;
    send_electronic_invoices: boolean;
    invoice_notes: string | null;
    notes: string | null;
    archived_at: Date | null;
    payday_id: string | null;
    payday_synced_at: Date | null;
    created_at: Date;
    updated_at: Date;
};

export type CustomerInput = Omit<CustomerRecord, "id" | "number" | "archived_at" | "payday_id" | "payday_synced_at" | "created_at" | "updated_at">;

export type ContactRecord = {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    title: string | null;
    notes: string | null;
    created_at: Date;
    updated_at: Date;
};

export type ContactInput = Pick<ContactRecord, "name" | "email" | "phone" | "title" | "notes">;

/** A contact's connection to a customer. */
export type LinkRecord = {
    customer_id: string;
    contact_id: string;
    role: string | null;
    billing: boolean;
    created_at: Date;
};

export type InvoiceStatus = "DRAFT" | "SENT" | "PAID" | "CREDIT" | "CANCELLED";
export type NumberSource = "PAYDAY" | "LOCAL";

export type LineRecord = {
    id: string;
    position: number;
    description: string;
    comment: string | null;
    sku: string | null;
    quantity: number;
    unit_price: number;
    vat_percent: number;
    discount_percent: number;
    amount_excl_vat: number;
    amount_vat: number;
};

export type LineInput = Pick<LineRecord, "description" | "comment" | "sku" | "quantity" | "unit_price" | "vat_percent" | "discount_percent">;

export type InvoiceRecord = {
    id: string;
    number: number | null;
    number_source: NumberSource | null;
    status: InvoiceStatus;
    customer_id: string;
    payor_id: string | null;
    description: string | null;
    reference: string | null;
    invoice_date: Date;
    due_date: Date;
    final_due_date: Date;
    currency: Currency;
    create_claim: boolean;
    send_email: boolean;
    amount_excl_vat: number;
    amount_vat: number;
    amount_incl_vat: number;
    issued_at: Date | null;
    paid_date: Date | null;
    payment_method: string | null;
    payday_payment_type_id: string | null;
    cancelled_date: Date | null;
    pay_token: string | null;
    payday_id: string | null;
    payday_synced_at: Date | null;
    payday_pending: boolean;
    payday_error: string | null;
    created_at: Date;
    updated_at: Date;
    lines: LineRecord[];
};

export type InvoiceInput = Pick<
    InvoiceRecord,
    "customer_id" | "payor_id" | "description" | "reference" | "invoice_date" | "due_date" | "final_due_date" | "currency" | "create_claim" | "send_email"
> & { lines: LineInput[] };

/** Status as people think of it: a booked invoice past its final due date is overdue. */
export type DisplayStatus = InvoiceStatus | "OVERDUE";

// ---- Dates ----------------------------------------------------------------------------------------
// Invoice dates are calendar dates, kept as UTC midnight (Iceland is on UTC all year).

export const today = () => {
    const d = new Date();
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

export const add_days = (d: Date, days: number) => new Date(d.getTime() + days * 86400_000);

/** Date -> "2026-11-27". */
export const iso_date = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : "");

/** "2026-11-27" -> Date at UTC midnight; null if it isn't a real date. */
export const parse_date = (s: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || iso_date(d) !== s ? null : d;
};

export const display_status = (i: Pick<InvoiceRecord, "status" | "final_due_date">, now = today()): DisplayStatus =>
    i.status === "SENT" && i.final_due_date < now ? "OVERDUE" : i.status;

/** Invoice number as shown: Payday numbers as is, provisional local numbers marked with a "B-" (bráðabirgða). */
export const invoice_number = (i: Pick<InvoiceRecord, "number" | "number_source">) =>
    i.number === null ? null : i.number_source === "LOCAL" ? `B-${i.number}` : String(i.number);
