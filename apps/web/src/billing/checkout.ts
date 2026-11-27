import { get_customer } from "@/src/billing/customers";
import { get_invoice_by_token } from "@/src/billing/invoices";
import { sync_pending } from "@/src/billing/service";
import { invoice_number, iso_date, type InvoiceRecord } from "@/src/billing/types";
import type { Dictionary } from "@/src/i18n/is";
import type { PayableSource } from "@/src/payments/checkout";
import { demo_mode } from "@/src/payments/store";
import type { Payable } from "@/src/payments/types";

/**
 * Paying an issued invoice by card: /greida/reikningur/<pay_token>, the same checkout as payment links.
 * The token is set when the invoice is issued and is shown on the invoice page in Bakvinnsla.
 */

const status = (i: InvoiceRecord): Payable["status"] => (i.status === "SENT" ? "open" : i.status === "PAID" ? "paid" : "expired");

const date = (d: Date, lang: string) =>
    new Intl.DateTimeFormat(lang === "is" ? "is-IS" : "en-GB", { dateStyle: "long", timeZone: "UTC" }).format(d);

export const invoice_payments: PayableSource = {
    kind: "invoice",

    // In demo mode the invoices are sample data: the page renders but never charges.
    is_demo: () => demo_mode(),

    async resolve(token, req) {
        const invoice = await get_invoice_by_token(token);
        if (!invoice || invoice.status === "DRAFT") return null;
        const customer = await get_customer(invoice.payor_id ?? invoice.customer_id);
        const t: Dictionary = req.res?.locals.t;
        const lang: string = req.res?.locals.lang ?? "is";
        const number = invoice_number(invoice) ?? "";

        return {
            kind: "invoice",
            id: token,
            merchant_reference: `INV-${number}`,
            title: invoice.description || `${t.payment.fields.invoice_number} ${number}`,
            amount: invoice.amount_incl_vat,
            currency: invoice.currency,
            details: [
                { key: "invoice_number", value: number },
                ...(invoice.reference ? [{ key: "reference" as const, value: invoice.reference }] : []),
                { key: "due_date", value: date(invoice.final_due_date, lang) },
                ...(customer ? [{ key: "customer" as const, value: customer.name }] : []),
            ],
            status: status(invoice),
            // Only the date is kept for invoices; show it as paid that day.
            paid_at: invoice.paid_date ?? undefined,
            email: customer?.email ?? undefined,
        };
    },

    async payment_relation(token) {
        const invoice = await get_invoice_by_token(token);
        return { invoice_id: invoice?.id ?? null };
    },

    async mark_paid(tx, token, at) {
        const invoice = await tx.invoice.findUnique({ where: { pay_token: token }, select: { id: true, payday_id: true } });
        if (!invoice) return;
        await tx.invoice.updateMany({
            where: { id: invoice.id, status: "SENT" },
            data: {
                status: "PAID",
                paid_date: new Date(`${iso_date(at)}T00:00:00Z`),
                payment_method: "card",
                // Booked in Payday: it has to be told about the payment too (after_paid, or by hand from the portal).
                payday_pending: !!invoice.payday_id,
            },
        });
    },

    async after_paid(token) {
        const invoice = await get_invoice_by_token(token);
        if (invoice?.payday_pending) await sync_pending(invoice.id);
    },
};
