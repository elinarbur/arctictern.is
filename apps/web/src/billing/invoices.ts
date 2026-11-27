import { billing_demo } from "@/src/billing/demo";
import { invoice_totals, line_amounts } from "@/src/billing/money";
import type { InvoiceInput, InvoiceRecord, InvoiceStatus, LineRecord, NumberSource } from "@/src/billing/types";
import { db, is_id, new_id, type Prisma } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";
import { randomBytes } from "crypto";

/** Invoices and their lines. Postgres via Prisma, or the in-memory sample data in demo mode (src/billing/demo.ts). */

/** Pay tokens are the only thing protecting /greida/reikningur/<token>, like payment link ids. */
export const PAY_TOKEN = /^[A-Za-z0-9]{24,64}$/;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export const new_pay_token = () => Array.from(randomBytes(24), (b) => ALPHABET[b % ALPHABET.length]).join("");

type DbInvoice = Prisma.InvoiceGetPayload<{ include: { lines: true } }>;

const from_db = (row: DbInvoice): InvoiceRecord => ({
    ...row,
    lines: row.lines
        .sort((a, b) => a.position - b.position)
        .map((l) => ({
            id: l.id,
            position: l.position,
            description: l.description,
            comment: l.comment,
            sku: l.sku,
            quantity: Number(l.quantity),
            unit_price: l.unit_price,
            vat_percent: Number(l.vat_percent),
            discount_percent: Number(l.discount_percent),
            amount_excl_vat: l.amount_excl_vat,
            amount_vat: l.amount_vat,
        })),
});

const by_newest = (a: InvoiceRecord, b: InvoiceRecord) =>
    +b.invoice_date - +a.invoice_date || (b.number ?? Infinity) - (a.number ?? Infinity) || +b.created_at - +a.created_at;

/** Lines with their amounts, and the invoice totals, from what was typed in. */
const priced = (input: InvoiceInput) => {
    const lines = input.lines.map((l, i) => ({ ...l, id: new_id("invoice_line"), position: i + 1, ...line_amounts(l) }));
    return { lines, totals: invoice_totals(input.lines) };
};

export const list_invoices = async (filter: { customer_ids?: Set<string> } = {}): Promise<InvoiceRecord[]> => {
    const ids = filter.customer_ids ? [...filter.customer_ids] : undefined;
    if (demo_mode()) {
        return billing_demo()
            .invoices.filter((i) => !ids || ids.includes(i.customer_id) || (i.payor_id !== null && ids.includes(i.payor_id)))
            .sort(by_newest);
    }
    const rows = await db().invoice.findMany({
        where: ids ? { OR: [{ customer_id: { in: ids } }, { payor_id: { in: ids } }] } : undefined,
        include: { lines: true },
    });
    return rows.map(from_db).sort(by_newest);
};

export const get_invoice = async (id: string): Promise<InvoiceRecord | null> => {
    if (!is_id(id, "invoice")) return null;
    if (demo_mode()) return billing_demo().invoices.find((i) => i.id === id) ?? null;
    const row = await db()
        .invoice.findUnique({ where: { id }, include: { lines: true } })
        .catch(() => null);
    return row ? from_db(row) : null;
};

export const get_invoice_by_token = async (token: string): Promise<InvoiceRecord | null> => {
    if (!PAY_TOKEN.test(token)) return null;
    if (demo_mode()) return billing_demo().invoices.find((i) => i.pay_token === token) ?? null;
    const row = await db().invoice.findUnique({ where: { pay_token: token }, include: { lines: true } });
    return row ? from_db(row) : null;
};

export const create_invoice = async (input: InvoiceInput): Promise<InvoiceRecord> => {
    const { lines, totals } = priced(input);
    const { lines: _, ...fields } = input;

    if (demo_mode()) {
        const now = new Date();
        const invoice: InvoiceRecord = {
            ...fields,
            ...totals,
            id: new_id("invoice"),
            number: null,
            number_source: null,
            status: "DRAFT",
            issued_at: null,
            paid_date: null,
            payment_method: null,
            payday_payment_type_id: null,
            cancelled_date: null,
            pay_token: null,
            payday_id: null,
            payday_synced_at: null,
            payday_pending: false,
            payday_error: null,
            created_at: now,
            updated_at: now,
            lines,
        };
        billing_demo().invoices.push(invoice);
        return invoice;
    }

    const row = await db().invoice.create({
        data: { id: new_id("invoice"), ...fields, ...totals, lines: { create: lines } },
        include: { lines: true },
    });
    return from_db(row);
};

/** Replaces a draft's fields and lines. Returns false if the invoice isn't a draft (any more). */
export const update_draft = async (id: string, input: InvoiceInput) => {
    const { lines, totals } = priced(input);
    const { lines: _, ...fields } = input;

    if (demo_mode()) {
        const invoice = billing_demo().invoices.find((i) => i.id === id);
        if (!invoice || invoice.status !== "DRAFT") return false;
        Object.assign(invoice, fields, totals, { lines, updated_at: new Date() });
        return true;
    }

    return db().$transaction(async (tx) => {
        const { count } = await tx.invoice.updateMany({ where: { id, status: "DRAFT" }, data: { ...fields, ...totals } });
        if (!count) return false;
        await tx.invoiceLine.deleteMany({ where: { invoice_id: id } });
        await tx.invoiceLine.createMany({ data: lines.map((l) => ({ ...l, invoice_id: id })) });
        return true;
    });
};

export const delete_draft = async (id: string) => {
    if (demo_mode()) {
        const data = billing_demo();
        const before = data.invoices.length;
        data.invoices = data.invoices.filter((i) => !(i.id === id && i.status === "DRAFT"));
        return data.invoices.length < before;
    }
    const { count } = await db().invoice.deleteMany({ where: { id, status: "DRAFT" } });
    return count > 0;
};

/** The next number in the provisional local series (used only while Payday isn't connected). */
const next_local_number = async (tx?: Prisma.TransactionClient) => {
    if (demo_mode()) {
        return Math.max(0, ...billing_demo().invoices.filter((i) => i.number_source === "LOCAL").map((i) => i.number ?? 0)) + 1;
    }
    const top = await (tx ?? db()).invoice.aggregate({ where: { number_source: "LOCAL" }, _max: { number: true } });
    return (top._max.number ?? 0) + 1;
};

type Issue = { number: number; number_source: NumberSource; payday_id?: string | null; status?: InvoiceStatus };

/**
 * Books a draft: gives it its number (Payday's, or the next local one when `number` is null) and a pay token.
 * Returns the updated invoice, or null if it wasn't a draft.
 */
export const mark_issued = async (id: string, issue: Omit<Issue, "number"> & { number: number | null }) => {
    const now = new Date();
    const fields = (number: number) => ({
        number,
        number_source: issue.number_source,
        status: issue.status ?? ("SENT" as InvoiceStatus),
        issued_at: now,
        pay_token: new_pay_token(),
        payday_id: issue.payday_id ?? null,
        payday_synced_at: issue.payday_id ? now : null,
        payday_error: null,
    });

    if (demo_mode()) {
        const invoice = billing_demo().invoices.find((i) => i.id === id);
        if (!invoice || invoice.status !== "DRAFT") return null;
        Object.assign(invoice, fields(issue.number ?? (await next_local_number())), { updated_at: now });
        return invoice;
    }

    return db().$transaction(
        async (tx) => {
            const number = issue.number ?? (await next_local_number(tx));
            const { count } = await tx.invoice.updateMany({ where: { id, status: "DRAFT" }, data: fields(number) });
            if (!count) return null;
            return from_db((await tx.invoice.findUnique({ where: { id }, include: { lines: true } }))!);
        },
        // Two drafts issued at the same moment must not get the same local number (the unique index would refuse it).
        { isolationLevel: "Serializable" },
    );
};

type Change = Partial<
    Pick<
        InvoiceRecord,
        | "status"
        | "paid_date"
        | "payment_method"
        | "payday_payment_type_id"
        | "cancelled_date"
        | "payday_id"
        | "payday_synced_at"
        | "payday_pending"
        | "payday_error"
    >
>;

/** Updates an invoice that's in one of `from` statuses. Returns false if it wasn't. */
export const change_invoice = async (id: string, from: InvoiceStatus[], change: Change) => {
    if (demo_mode()) {
        const invoice = billing_demo().invoices.find((i) => i.id === id);
        if (!invoice || !from.includes(invoice.status)) return false;
        Object.assign(invoice, change, { updated_at: new Date() });
        return true;
    }
    const { count } = await db().invoice.updateMany({ where: { id, status: { in: from } }, data: change });
    return count > 0;
};

/** The fields a copy of an invoice starts from (a new draft dated today). */
export const copy_input = (invoice: InvoiceRecord): Omit<InvoiceInput, "invoice_date" | "due_date" | "final_due_date"> => ({
    customer_id: invoice.customer_id,
    payor_id: invoice.payor_id,
    description: invoice.description,
    reference: null,
    currency: invoice.currency,
    create_claim: invoice.create_claim,
    send_email: invoice.send_email,
    lines: invoice.lines.map(({ description, comment, sku, quantity, unit_price, vat_percent, discount_percent }) => ({
        description,
        comment,
        sku,
        quantity,
        unit_price,
        vat_percent,
        discount_percent,
    })),
});

export type { LineRecord };
