import { descendant_ids, get_customer, list_customers } from "@/src/billing/customers";
import { copy_input, create_invoice, delete_draft, get_invoice, list_invoices, update_draft } from "@/src/billing/invoices";
import { parse_percent, parse_price, parse_quantity, price_input, VAT_RATES, vat_breakdown } from "@/src/billing/money";
import * as payday from "@/src/billing/payday";
import { cancel, issue_invoice, mark_paid, sync_pending, type Result } from "@/src/billing/service";
import {
    add_days,
    display_status,
    iso_date,
    parse_date,
    today,
    type CustomerRecord,
    type InvoiceInput,
    type InvoiceRecord,
    type LineInput,
} from "@/src/billing/types";
import { db } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";
import { contract_for_currency } from "@/src/settings/store";
import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";
import { portal_component } from "@/src/portal/component";
import { outstanding } from "@/src/portal/customers";
import { checked, h, list, optional, query, text } from "@/src/portal/forms";
import express, { Request, Response } from "express";
import { Readable } from "stream";

/**
 * Invoices component of the staff portal, mounted at /bakvinnsla/reikningar: drafting invoices, issuing them
 * (booked in Payday when it's connected, src/billing/service.ts), recording payments and cancelling.
 */

const component = portal_component(
    "invoices",
    "/reikningar",
    [{ key: "invoices", path: "" }],
    (t) => t.portal.invoices.nav,
);

const CURRENCIES = Object.keys(CURRENCY_EXPONENT) as Currency[];
const FILTERS = ["all", "draft", "open", "overdue", "paid", "cancelled"] as const;
type Filter = (typeof FILTERS)[number];
const LOCAL_METHODS = ["transfer", "claim", "cash", "other"] as const;

const router = express.Router();

router.use((req, res, next) => {
    res.locals.price_input = price_input;
    res.locals.iso_date = iso_date;
    next();
});

const matches_filter = (i: InvoiceRecord, f: Filter) => {
    const s = display_status(i);
    switch (f) {
        case "draft":
            return s === "DRAFT";
        case "open":
            return s === "SENT" || s === "OVERDUE";
        case "overdue":
            return s === "OVERDUE";
        case "paid":
            return s === "PAID";
        case "cancelled":
            return s === "CANCELLED" || s === "CREDIT";
        default:
            return true;
    }
};

// ---- Form -----------------------------------------------------------------------------------------

type LineValues = { description: string; comment: string; sku: string; quantity: string; price: string; vat: string; discount: string };
type FormValues = {
    customer_id: string;
    payor_id: string;
    description: string;
    reference: string;
    invoice_date: string;
    due_date: string;
    final_due_date: string;
    currency: string;
    create_claim: boolean;
    send_email: boolean;
    lines: LineValues[];
};

const EMPTY_LINE: LineValues = { description: "", comment: "", sku: "", quantity: "1", price: "", vat: "24", discount: "" };

const values_of = (i: Omit<InvoiceInput, "lines"> & { lines: LineInput[] }): FormValues => ({
    customer_id: i.customer_id,
    payor_id: i.payor_id ?? "",
    description: i.description ?? "",
    reference: i.reference ?? "",
    invoice_date: iso_date(i.invoice_date),
    due_date: iso_date(i.due_date),
    final_due_date: iso_date(i.final_due_date),
    currency: i.currency,
    create_claim: i.create_claim,
    send_email: i.send_email,
    lines: i.lines.map((l) => ({
        description: l.description,
        comment: l.comment ?? "",
        sku: l.sku ?? "",
        quantity: String(l.quantity).replace(".", ","),
        price: price_input(l.unit_price, i.currency),
        vat: String(l.vat_percent),
        discount: l.discount_percent ? String(l.discount_percent).replace(".", ",") : "",
    })),
});

/** A new invoice for `customer` (or none yet), dated today with the customer's terms. */
const new_values = (customer: CustomerRecord | null): FormValues => {
    const d = today();
    return {
        customer_id: customer?.id ?? "",
        payor_id: "",
        description: "",
        reference: "",
        invoice_date: iso_date(d),
        due_date: iso_date(add_days(d, customer?.due_days ?? 0)),
        final_due_date: iso_date(add_days(d, customer?.final_due_days ?? 14)),
        currency: customer?.currency ?? "ISK",
        create_claim: customer?.create_claim ?? false,
        send_email: true,
        lines: [{ ...EMPTY_LINE }],
    };
};

const read_invoice = (req: Request, res: Response, customers: CustomerRecord[]) => {
    const e = res.locals.t.portal.invoices.errors;
    const errors: Record<string, string> = {};
    const line_errors: Record<number, Record<string, boolean>> = {};

    const cols = {
        description: list(req, "line_description", 500),
        comment: list(req, "line_comment", 500),
        sku: list(req, "line_sku", 60),
        quantity: list(req, "line_quantity", 20),
        price: list(req, "line_price", 30),
        vat: list(req, "line_vat", 10),
        discount: list(req, "line_discount", 10),
    };
    const rows: LineValues[] = cols.description.map((_, i) => ({
        description: cols.description[i] ?? "",
        comment: cols.comment[i] ?? "",
        sku: cols.sku[i] ?? "",
        quantity: cols.quantity[i] ?? "",
        price: cols.price[i] ?? "",
        vat: cols.vat[i] ?? "",
        discount: cols.discount[i] ?? "",
    }));
    // A row that's been left blank (or only has the default quantity/VAT) is ignored rather than an error.
    const lines_values = rows.filter((r) => r.description || r.price || r.comment || r.sku);

    const values: FormValues = {
        customer_id: text(req, "customer_id", 40),
        payor_id: text(req, "payor_id", 40),
        description: text(req, "description", 1024),
        reference: text(req, "reference", 100),
        invoice_date: text(req, "invoice_date", 10),
        due_date: text(req, "due_date", 10),
        final_due_date: text(req, "final_due_date", 10),
        currency: text(req, "currency", 3),
        create_claim: checked(req, "create_claim"),
        send_email: checked(req, "send_email"),
        lines: lines_values.length ? lines_values : [{ ...EMPTY_LINE }],
    };

    const customer = customers.find((c) => c.id === values.customer_id);
    if (!customer) errors.customer_id = e.customer_required;
    const payor = values.payor_id && values.payor_id !== values.customer_id ? customers.find((c) => c.id === values.payor_id) : null;

    const currency = CURRENCIES.includes(values.currency as Currency) ? (values.currency as Currency) : "ISK";

    const invoice_date = parse_date(values.invoice_date);
    const due_date = parse_date(values.due_date);
    const final_due_date = parse_date(values.final_due_date);
    if (!invoice_date) errors.invoice_date = e.date_invalid;
    if (!due_date) errors.due_date = e.date_invalid;
    else if (invoice_date && due_date < invoice_date) errors.due_date = e.due_before_invoice;
    if (!final_due_date) errors.final_due_date = e.date_invalid;
    else if (due_date && final_due_date < due_date) errors.final_due_date = e.final_before_due;

    const lines: LineInput[] = [];
    lines_values.forEach((r, i) => {
        const bad: Record<string, boolean> = {};
        const quantity = parse_quantity(r.quantity);
        const unit_price = parse_price(r.price, currency);
        const vat_percent = parse_percent(r.vat);
        const discount_percent = r.discount ? parse_percent(r.discount) : 0;
        if (!r.description) bad.description = true;
        if (quantity === null) bad.quantity = true;
        if (unit_price === null) bad.price = true;
        if (vat_percent === null) bad.vat = true;
        if (discount_percent === null) bad.discount = true;
        if (Object.keys(bad).length) line_errors[i] = bad;
        else
            lines.push({
                description: r.description,
                comment: optional(r.comment),
                sku: optional(r.sku),
                quantity: quantity!,
                unit_price: unit_price!,
                vat_percent: vat_percent!,
                discount_percent: discount_percent!,
            });
    });
    if (!lines_values.length) errors.lines = e.lines_required;
    else if (Object.keys(line_errors).length) errors.lines = e.line_invalid;

    const input: InvoiceInput = {
        customer_id: customer?.id ?? "",
        payor_id: payor?.id ?? null,
        description: optional(values.description),
        reference: optional(values.reference),
        invoice_date: invoice_date!,
        due_date: due_date!,
        final_due_date: final_due_date!,
        currency,
        create_claim: values.create_claim,
        send_email: values.send_email,
        lines,
    };
    return { values, errors, line_errors, input };
};

const render_form = async (
    res: Response,
    editing: InvoiceRecord | null,
    values: FormValues,
    errors: Record<string, string> = {},
    line_errors: Record<number, Record<string, boolean>> = {},
) => {
    const all = await list_customers();
    // Archived customers aren't offered, except the one a draft already has.
    const customers = all.filter((c) => !c.archived_at || c.id === values.customer_id || c.id === values.payor_id);
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/invoices/invoice-form", {
        editing,
        values,
        errors,
        line_errors,
        customers,
        currencies: CURRENCIES,
        vat_rates: VAT_RATES,
        exponents: CURRENCY_EXPONENT,
        payday_configured: (await payday.payday_configured()),
    });
};

// ---- Routes ---------------------------------------------------------------------------------------

router.get(
    "/",
    component("invoices"),
    h(async (req, res) => {
        const filter = (FILTERS as readonly string[]).includes(query(req, "stada")) ? (query(req, "stada") as Filter) : "all";
        const q = query(req, "q").slice(0, 100).toLowerCase();
        const customers = await list_customers();
        const customer = customers.find((c) => c.id === query(req, "vidskiptavinur")) ?? null;
        const all = await list_invoices(customer ? { customer_ids: descendant_ids(customers, customer.id) } : {});
        const by_id = new Map(customers.map((c) => [c.id, c]));

        const counts = Object.fromEntries(FILTERS.map((f) => [f, all.filter((i) => matches_filter(i, f)).length])) as Record<Filter, number>;
        const invoices = all
            .filter((i) => matches_filter(i, filter))
            .map((i) => ({ ...i, customer: by_id.get(i.customer_id) }))
            .filter(
                (i) =>
                    !q ||
                    [res.locals.invoice_number(i), i.customer?.name, i.description, i.reference].some((s) => s && String(s).toLowerCase().includes(q)),
            );

        res.render("portal/invoices/list", {
            invoices,
            filter,
            filters: FILTERS,
            counts,
            q,
            customer,
            stats: {
                outstanding: outstanding(all),
                overdue: outstanding(all.filter((i) => display_status(i) === "OVERDUE")),
                drafts: counts.draft,
            },
            payday_configured: (await payday.payday_configured()),
        });
    }),
);

// The Payday connection is set up under Stillingar now.
router.get("/payday", (req, res) => res.redirect(res.locals.url(`${res.locals.portal_root}/stillingar/payday`)));

router.get(
    "/nyr",
    component("invoices"),
    h(async (req, res) => {
        // ?afrit=<id>: a copy of an existing invoice, as a new draft dated today.
        const source = query(req, "afrit") ? await get_invoice(query(req, "afrit")) : null;
        const customer = await get_customer(source?.customer_id ?? query(req, "vidskiptavinur"));
        const values = new_values(customer);
        if (source) {
            const copy = copy_input(source);
            Object.assign(values, values_of({ ...copy, invoice_date: today(), due_date: today(), final_due_date: today() }), {
                invoice_date: values.invoice_date,
                due_date: values.due_date,
                final_due_date: values.final_due_date,
            });
        }
        await render_form(res, null, values);
    }),
);

router.post(
    "/",
    component("invoices"),
    h(async (req, res) => {
        const { values, errors, line_errors, input } = read_invoice(req, res, await list_customers());
        if (Object.keys(errors).length) return render_form(res, null, values, errors, line_errors);
        const invoice = await create_invoice(input);
        res.redirect(res.locals.url(`${res.locals.invoices_base}/${invoice.id}`));
    }),
);

/** Card payments made on the invoice's payment page. */
const card_payments = async (invoice_id: string) => {
    if (demo_mode()) return [];
    return db().payment.findMany({
        where: { invoice_id },
        orderBy: { created_at: "desc" },
        select: { id: true, status: true, amount: true, currency: true, email: true, card_brand: true, created_at: true, error: true },
    });
};

const render_invoice = async (res: Response, invoice: InvoiceRecord, action_error: string | null = null) => {
    const [customer, payor, payments] = await Promise.all([
        get_customer(invoice.customer_id),
        invoice.payor_id ? get_customer(invoice.payor_id) : null,
        card_payments(invoice.id),
    ]);

    // Payment methods for "record payment": Payday's payment types for invoices booked there, a simple list otherwise.
    let payday_types: payday.PaydayPaymentType[] = [];
    let types_error: string | null = null;
    if (invoice.status === "SENT" && invoice.payday_id && (await payday.payday_configured())) {
        try {
            payday_types = await payday.payment_types();
        } catch (err) {
            types_error = err instanceof Error ? err.message : String(err);
        }
    }

    const e = res.locals.t.portal.invoices.errors as Record<string, string>;
    res.status(action_error ? 409 : 200).render("portal/invoices/invoice", {
        invoice,
        status: display_status(invoice),
        customer,
        payor,
        payments,
        vat: vat_breakdown(invoice.lines),
        payday_configured: (await payday.payday_configured()),
        payday_types,
        types_error,
        local_methods: LOCAL_METHODS,
        action_error: action_error ? (e[action_error] ?? action_error) : null,
        pay_link: invoice.pay_token ? `${res.locals.public_url}/greida/reikningur/${invoice.pay_token}` : null,
        // Card payment goes through the contract for the invoice's currency (Stillingar -> Verifone).
        card_contract: await contract_for_currency(invoice.currency),
    });
};

/** Runs an action on an invoice: redirects back on success, shows the invoice with the error otherwise. */
const act = (fn: (invoice: InvoiceRecord, req: Request) => Promise<Result>) =>
    h(async (req, res, next) => {
        const invoice = await get_invoice(req.params.id as string);
        if (!invoice) return next();
        const result = await fn(invoice, req);
        if (result.ok) return res.redirect(res.locals.url(`${res.locals.invoices_base}/${invoice.id}`));
        await render_invoice(res, (await get_invoice(invoice.id)) ?? invoice, result.error);
    });

router.get(
    "/:id",
    component("invoices"),
    h(async (req, res, next) => {
        const invoice = await get_invoice(req.params.id as string);
        if (!invoice) return next();
        await render_invoice(res, invoice);
    }),
);

router.get(
    "/:id/breyta",
    component("invoices"),
    h(async (req, res, next) => {
        const invoice = await get_invoice(req.params.id as string);
        if (!invoice) return next();
        if (invoice.status !== "DRAFT") return res.redirect(res.locals.url(`${res.locals.invoices_base}/${invoice.id}`));
        await render_form(res, invoice, values_of(invoice));
    }),
);

router.post(
    "/:id",
    component("invoices"),
    h(async (req, res, next) => {
        const invoice = await get_invoice(req.params.id as string);
        if (!invoice) return next();
        const { values, errors, line_errors, input } = read_invoice(req, res, await list_customers());
        if (Object.keys(errors).length) return render_form(res, invoice, values, errors, line_errors);
        if (!(await update_draft(invoice.id, input))) return render_invoice(res, invoice, "not_draft");
        res.redirect(res.locals.url(`${res.locals.invoices_base}/${invoice.id}`));
    }),
);

router.post("/:id/gefa-ut", component("invoices"), act((invoice) => issue_invoice(invoice.id)));

router.post(
    "/:id/eyda",
    component("invoices"),
    h(async (req, res, next) => {
        const invoice = await get_invoice(req.params.id as string);
        if (!invoice) return next();
        if (!(await delete_draft(invoice.id))) return render_invoice(res, invoice, "not_draft");
        res.redirect(res.locals.url(res.locals.invoices_base));
    }),
);

router.post(
    "/:id/greitt",
    component("invoices"),
    act(async (invoice, req) => {
        const paid_date = parse_date(text(req, "paid_date", 10));
        if (!paid_date) return { ok: false, error: "date_invalid" };
        const method = text(req, "method", 100);
        if (method.startsWith("payday:")) {
            const types = await payday.payment_types().catch(() => []);
            const type = types.find((t) => t.id === method.slice(7));
            if (!type) return { ok: false, error: "payment_type" };
            return mark_paid(invoice.id, paid_date, { name: type.title, payday_type_id: type.id });
        }
        if (!(LOCAL_METHODS as readonly string[]).includes(method)) return { ok: false, error: "method_required" };
        if (invoice.payday_id) return { ok: false, error: "payment_type" };
        const t = req.res!.locals.t.portal.invoices.paid.methods as Record<string, string>;
        return mark_paid(invoice.id, paid_date, { name: t[method], payday_type_id: null });
    }),
);

router.post(
    "/:id/ogilda",
    component("invoices"),
    act((invoice) => cancel(invoice.id, today())),
);

router.post(
    "/:id/payday",
    component("invoices"),
    act((invoice) => sync_pending(invoice.id)),
);

router.get(
    "/:id/pdf",
    h(async (req, res, next) => {
        const invoice = await get_invoice(req.params.id as string);
        if (!invoice?.payday_id || !(await payday.payday_configured())) return next();
        const pdf = await payday.invoice_pdf(invoice.payday_id);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename="reikningur-${invoice.number}.pdf"`);
        if (!pdf.body) return res.end();
        Readable.fromWeb(pdf.body as import("stream/web").ReadableStream).pipe(res);
    }),
);

export const invoices_component = router;
