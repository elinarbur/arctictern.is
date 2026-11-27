import { get_contact, get_customer, list_links, update_customer } from "@/src/billing/customers";
import { change_invoice, get_invoice, mark_issued } from "@/src/billing/invoices";
import * as payday from "@/src/billing/payday";
import type { CustomerRecord, InvoiceRecord } from "@/src/billing/types";

/**
 * What happens to an invoice after it's drafted, with Payday kept in step when it's connected:
 *
 *   issue      DRAFT -> SENT   Payday books it and gives it its number (or a local provisional number)
 *   mark paid  SENT  -> PAID   also in Payday, with the payment type chosen
 *   cancel     SENT  -> CANCELLED
 *
 * Card payments (src/billing/checkout.ts) mark the invoice paid in our database inside the payment transaction
 * and leave `payday_pending` set; `sync_pending` sends that to Payday.
 */

export type Result = { ok: true; invoice?: InvoiceRecord } | { ok: false; error: string };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The customer's Payday id, creating or updating the customer there first. Saved on our customer. */
const payday_customer_id = async (customer: CustomerRecord) => {
    const billing = (await list_links({ customer_id: customer.id })).find((l) => l.billing);
    const contact = billing ? await get_contact(billing.contact_id) : null;
    const id = await payday.ensure_customer(customer, contact?.name);
    await update_customer(customer.id, { payday_id: id, payday_synced_at: new Date() });
    return id;
};

export const issue_invoice = async (id: string): Promise<Result> => {
    const invoice = await get_invoice(id);
    if (!invoice || invoice.status !== "DRAFT") return { ok: false, error: "not_draft" };
    if (!invoice.lines.length) return { ok: false, error: "no_lines" };

    if (!(await payday.payday_configured())) {
        const issued = await mark_issued(id, { number: null, number_source: "LOCAL" });
        return issued ? { ok: true, invoice: issued } : { ok: false, error: "not_draft" };
    }

    try {
        const customer = await get_customer(invoice.customer_id);
        if (!customer) return { ok: false, error: "no_customer" };
        const payor = invoice.payor_id ? await get_customer(invoice.payor_id) : null;
        const customer_pid = await payday_customer_id(customer);
        const payor_pid = payor ? await payday_customer_id(payor) : null;

        const booked = await payday.create_invoice(invoice, customer_pid, payor_pid);
        const issued = await mark_issued(id, { number: booked.number, number_source: "PAYDAY", payday_id: booked.id });
        if (!issued) {
            // Someone issued it at the same time; Payday now has it twice. Loud, so it gets cancelled there by hand.
            console.error(`[billing] invoice ${id} was booked in Payday as ${booked.number} but was no longer a draft here`);
            return { ok: false, error: "not_draft" };
        }
        return { ok: true, invoice: issued };
    } catch (err) {
        console.error(`[billing] issuing invoice ${id} in Payday failed:`, err);
        return { ok: false, error: message(err) };
    }
};

export const mark_paid = async (id: string, paid_date: Date, method: { name: string; payday_type_id: string | null }): Promise<Result> => {
    const invoice = await get_invoice(id);
    if (!invoice || invoice.status !== "SENT") return { ok: false, error: "not_open" };

    if (invoice.payday_id) {
        if (!method.payday_type_id) return { ok: false, error: "payment_type" };
        try {
            await payday.mark_invoice_paid(invoice.payday_id, paid_date, method.payday_type_id);
        } catch (err) {
            return { ok: false, error: message(err) };
        }
    }

    await change_invoice(id, ["SENT"], {
        status: "PAID",
        paid_date,
        payment_method: method.name,
        payday_payment_type_id: method.payday_type_id,
        payday_synced_at: invoice.payday_id ? new Date() : null,
        payday_pending: false,
        payday_error: null,
    });
    return { ok: true };
};

export const cancel = async (id: string, date: Date): Promise<Result> => {
    const invoice = await get_invoice(id);
    if (!invoice || invoice.status !== "SENT") return { ok: false, error: "not_open" };

    if (invoice.payday_id) {
        try {
            await payday.cancel_invoice(invoice.payday_id, date);
        } catch (err) {
            return { ok: false, error: message(err) };
        }
    }
    await change_invoice(id, ["SENT"], { status: "CANCELLED", cancelled_date: date, payday_synced_at: invoice.payday_id ? new Date() : null });
    return { ok: true };
};

/** Sends a card payment recorded here to Payday. */
export const sync_pending = async (id: string): Promise<Result> => {
    const invoice = await get_invoice(id);
    if (!invoice?.payday_pending || !invoice.payday_id || !invoice.paid_date) return { ok: false, error: "nothing_pending" };
    const type = invoice.payday_payment_type_id || (await payday.payday_config())?.card_payment_type_id;
    if (!type) return { ok: false, error: "card_payment_type" };
    try {
        await payday.mark_invoice_paid(invoice.payday_id, invoice.paid_date, type);
        await change_invoice(id, ["PAID"], { payday_pending: false, payday_error: null, payday_synced_at: new Date(), payday_payment_type_id: type });
        return { ok: true };
    } catch (err) {
        await change_invoice(id, ["PAID"], { payday_error: message(err) });
        return { ok: false, error: message(err) };
    }
};
