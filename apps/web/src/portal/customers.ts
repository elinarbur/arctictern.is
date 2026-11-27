import {
    ancestors,
    as_tree,
    create_contact,
    create_customer,
    delete_contact,
    delete_customer,
    descendant_ids,
    DuplicateKennitalaError,
    get_contact,
    get_customer,
    link_contact,
    list_contacts,
    list_customers,
    list_links,
    search_contacts,
    search_customers,
    set_archived,
    unlink_contact,
    update_contact,
    update_customer,
} from "@/src/billing/customers";
import { list_invoices } from "@/src/billing/invoices";
import { format_kennitala, is_company, parse_kennitala } from "@/src/billing/kennitala";
import { payday_configured } from "@/src/billing/payday";
import type { ContactInput, CustomerInput, CustomerRecord, InvoiceRecord } from "@/src/billing/types";
import { COUNTRY_CODES } from "@/src/payments/countries";
import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";
import { portal_component } from "@/src/portal/component";
import { checked, EMAIL, h, optional, query, text } from "@/src/portal/forms";
import express, { Request, Response } from "express";

/**
 * Customers component of the staff portal, mounted at /bakvinnsla/vidskiptavinir: customer profiles (which nest
 * as parent company / subsidiaries) and the contacts connected to them.
 */

const component = portal_component(
    "customers",
    "/vidskiptavinir",
    [
        { key: "customers", path: "" },
        { key: "contacts", path: "/tengilidir" },
    ],
    (t) => t.portal.customers.nav,
);

const CURRENCIES = Object.keys(CURRENCY_EXPONENT) as Currency[];

const router = express.Router();

router.use((req, res, next) => {
    const lang: string = res.locals.lang;
    const names = new Intl.DisplayNames([lang === "is" ? "is" : "en"], { type: "region" });
    res.locals.kt = format_kennitala;
    res.locals.country_name = (code: string) => names.of(code) ?? code;
    res.locals.countries = COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, lang));
    next();
});

/** Unpaid totals per currency: [{ amount, currency }]. */
export const outstanding = (invoices: InvoiceRecord[]) => {
    const by = new Map<Currency, number>();
    for (const i of invoices) if (i.status === "SENT") by.set(i.currency, (by.get(i.currency) ?? 0) + i.amount_incl_vat);
    return [...by].map(([currency, amount]) => ({ currency, amount }));
};

// ---- Customer form --------------------------------------------------------------------------------

type Values = Record<string, string | boolean>;

const values_of = (c: CustomerRecord): Values => ({
    name: c.name,
    kennitala: format_kennitala(c.kennitala),
    vat_number: c.vat_number ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    address: c.address ?? "",
    zip_code: c.zip_code ?? "",
    city: c.city ?? "",
    country: c.country,
    language: c.language,
    parent_id: c.parent_id ?? "",
    due_days: String(c.due_days),
    final_due_days: String(c.final_due_days),
    currency: c.currency,
    create_claim: c.create_claim,
    send_electronic_invoices: c.send_electronic_invoices,
    invoice_notes: c.invoice_notes ?? "",
    notes: c.notes ?? "",
});

const DEFAULTS: Values = { country: "IS", language: "is", due_days: "0", final_due_days: "14", currency: "ISK" };

const read_customer = (req: Request, res: Response, all: CustomerRecord[], own_id?: string) => {
    const e = res.locals.t.portal.customers.errors;
    const values: Values = {
        name: text(req, "name", 200),
        kennitala: text(req, "kennitala", 20),
        vat_number: text(req, "vat_number", 40),
        email: text(req, "email", 200),
        phone: text(req, "phone", 40),
        address: text(req, "address", 200),
        zip_code: text(req, "zip_code", 20),
        city: text(req, "city", 100),
        country: text(req, "country", 2).toUpperCase(),
        language: text(req, "language", 2) === "en" ? "en" : "is",
        parent_id: text(req, "parent_id", 40),
        due_days: text(req, "due_days", 5),
        final_due_days: text(req, "final_due_days", 5),
        currency: text(req, "currency", 3),
        create_claim: checked(req, "create_claim"),
        send_electronic_invoices: checked(req, "send_electronic_invoices"),
        invoice_notes: text(req, "invoice_notes", 1000),
        notes: text(req, "notes", 2000),
    };
    const errors: Record<string, string> = {};

    if (!values.name) errors.name = e.required;
    const kennitala = values.kennitala ? parse_kennitala(values.kennitala as string) : null;
    if (values.kennitala && !kennitala) errors.kennitala = e.kennitala_invalid;
    if (values.email && !EMAIL.test(values.email as string)) errors.email = e.email_invalid;
    if (!COUNTRY_CODES.includes(values.country as string)) errors.country = e.country_invalid;

    const parent = values.parent_id ? all.find((c) => c.id === values.parent_id) : null;
    if (values.parent_id && !parent) values.parent_id = "";
    if (parent && own_id && descendant_ids(all, own_id).has(parent.id)) errors.parent_id = e.parent_cycle;

    const days = (s: string) => (/^\d{1,3}$/.test(s) && Number(s) <= 365 ? Number(s) : null);
    const due_days = days(values.due_days as string);
    const final_due_days = days(values.final_due_days as string);
    if (due_days === null) errors.due_days = e.days_invalid;
    if (final_due_days === null) errors.final_due_days = e.days_invalid;
    else if (due_days !== null && final_due_days < due_days) errors.final_due_days = e.final_before_due;

    const currency = CURRENCIES.includes(values.currency as Currency) ? (values.currency as Currency) : "ISK";

    const input: CustomerInput = {
        name: values.name as string,
        kennitala,
        vat_number: optional(values.vat_number as string),
        email: optional(values.email as string),
        phone: optional(values.phone as string),
        address: optional(values.address as string),
        zip_code: optional(values.zip_code as string),
        city: optional(values.city as string),
        country: values.country as string,
        language: values.language as string,
        parent_id: parent?.id ?? null,
        due_days: due_days ?? 0,
        final_due_days: final_due_days ?? 14,
        currency,
        create_claim: values.create_claim as boolean,
        send_electronic_invoices: values.send_electronic_invoices as boolean,
        invoice_notes: optional(values.invoice_notes as string),
        notes: optional(values.notes as string),
    };
    return { values, errors, input };
};

/** Parents a customer can have: anything but itself and its own subsidiaries (archived ones too, so history fits). */
const parent_options = (all: CustomerRecord[], own_id?: string) => {
    const excluded = own_id ? descendant_ids(all, own_id) : new Set<string>();
    return as_tree(all)
        .filter(({ customer }) => !excluded.has(customer.id))
        .map(({ customer, depth }) => ({ id: customer.id, label: `${" ".repeat(depth)}${customer.name}`, archived: !!customer.archived_at }));
};

const render_form = (res: Response, all: CustomerRecord[], editing: CustomerRecord | null, values: Values, errors: Record<string, string> = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/customers/customer-form", {
        editing,
        values,
        errors,
        parents: parent_options(all, editing?.id),
        currencies: CURRENCIES,
    });

// ---- Routes: contacts (before /:id) -----------------------------------------------------------------

const read_contact = (req: Request, res: Response) => {
    const e = res.locals.t.portal.customers.errors;
    const values = {
        name: text(req, "name", 200),
        title: text(req, "title", 100),
        email: text(req, "email", 200),
        phone: text(req, "phone", 40),
        notes: text(req, "notes", 2000),
    };
    const errors: Record<string, string> = {};
    if (!values.name) errors.name = e.required;
    if (values.email && !EMAIL.test(values.email)) errors.email = e.email_invalid;
    const input: ContactInput = {
        name: values.name,
        title: optional(values.title),
        email: optional(values.email),
        phone: optional(values.phone),
        notes: optional(values.notes),
    };
    return { values, errors, input };
};

router.get(
    "/tengilidir",
    component("contacts"),
    h(async (req, res) => {
        const q = query(req, "q").slice(0, 100);
        const [contacts, links, customers] = await Promise.all([list_contacts(), list_links(), list_customers()]);
        const by_id = new Map(customers.map((c) => [c.id, c]));
        const rows = search_contacts(contacts, q).map((c) => ({
            ...c,
            customers: links.filter((l) => l.contact_id === c.id).map((l) => ({ ...l, customer: by_id.get(l.customer_id)! })),
        }));
        res.render("portal/customers/contacts", { contacts: rows, q });
    }),
);

router.get("/tengilidir/nyr", component("contacts"), (req, res) => res.render("portal/customers/contact-form", { editing: null, values: {}, errors: {} }));

router.post(
    "/tengilidir",
    component("contacts"),
    h(async (req, res) => {
        const { values, errors, input } = read_contact(req, res);
        if (Object.keys(errors).length) return res.status(400).render("portal/customers/contact-form", { editing: null, values, errors });
        const contact = await create_contact(input);
        res.redirect(res.locals.url(`${res.locals.customers_base}/tengilidir/${contact.id}`));
    }),
);

router.get(
    "/tengilidir/:cid",
    component("contacts"),
    h(async (req, res, next) => {
        const contact = await get_contact(req.params.cid as string);
        if (!contact) return next();
        const [links, customers] = await Promise.all([list_links({ contact_id: contact.id }), list_customers()]);
        const by_id = new Map(customers.map((c) => [c.id, c]));
        const connected = links.map((l) => ({ ...l, customer: by_id.get(l.customer_id)! })).filter((l) => l.customer);
        const ids = new Set(links.map((l) => l.customer_id));
        res.render("portal/customers/contact", {
            contact,
            links: connected,
            choices: as_tree(customers.filter((c) => !c.archived_at && !ids.has(c.id))).map(({ customer, depth }) => ({
                id: customer.id,
                label: `${" ".repeat(depth)}${customer.name}`,
            })),
        });
    }),
);

router.get(
    "/tengilidir/:cid/breyta",
    component("contacts"),
    h(async (req, res, next) => {
        const contact = await get_contact(req.params.cid as string);
        if (!contact) return next();
        const values = { name: contact.name, title: contact.title ?? "", email: contact.email ?? "", phone: contact.phone ?? "", notes: contact.notes ?? "" };
        res.render("portal/customers/contact-form", { editing: contact, values, errors: {} });
    }),
);

router.post(
    "/tengilidir/:cid",
    component("contacts"),
    h(async (req, res, next) => {
        const contact = await get_contact(req.params.cid as string);
        if (!contact) return next();
        const { values, errors, input } = read_contact(req, res);
        if (Object.keys(errors).length) return res.status(400).render("portal/customers/contact-form", { editing: contact, values, errors });
        await update_contact(contact.id, input);
        res.redirect(res.locals.url(`${res.locals.customers_base}/tengilidir/${contact.id}`));
    }),
);

router.post(
    "/tengilidir/:cid/eyda",
    h(async (req, res) => {
        await delete_contact(req.params.cid as string);
        res.redirect(res.locals.url(`${res.locals.customers_base}/tengilidir`));
    }),
);

/** From the contact's page: connect it to a customer. */
router.post(
    "/tengilidir/:cid/vidskiptavinir",
    h(async (req, res, next) => {
        const contact = await get_contact(req.params.cid as string);
        const customer = await get_customer(text(req, "customer_id", 40));
        if (!contact) return next();
        if (customer) await link_contact(customer.id, contact.id, optional(text(req, "role", 100)), checked(req, "billing"));
        res.redirect(res.locals.url(`${res.locals.customers_base}/tengilidir/${contact.id}`));
    }),
);

// ---- Routes: customers ----------------------------------------------------------------------------

router.get(
    "/",
    component("customers"),
    h(async (req, res) => {
        const q = query(req, "q").slice(0, 100);
        const show_archived = query(req, "geymsla") === "1";
        const [customers, links, invoices] = await Promise.all([list_customers(), list_links(), list_invoices()]);

        const visible = customers.filter((c) => show_archived || !c.archived_at);
        const by_id = new Map(customers.map((c) => [c.id, c]));
        // A search shows a flat list of hits (with their parent named); otherwise the full tree.
        const rows = q ? search_customers(visible, q).map((customer) => ({ customer, depth: 0 })) : as_tree(visible);

        res.render("portal/customers/list", {
            q,
            show_archived,
            archived_count: customers.filter((c) => c.archived_at).length,
            rows: rows.map(({ customer, depth }) => ({
                ...customer,
                depth,
                parent: customer.parent_id ? by_id.get(customer.parent_id) : null,
                contact_count: links.filter((l) => l.customer_id === customer.id).length,
                outstanding: outstanding(invoices.filter((i) => i.customer_id === customer.id)),
                person: !!customer.kennitala && !is_company(customer.kennitala),
            })),
        });
    }),
);

router.get(
    "/nyr",
    component("customers"),
    h(async (req, res) => {
        const all = await list_customers();
        // "New subsidiary" from a customer's page: start from the parent's invoicing settings.
        const parent = all.find((c) => c.id === query(req, "yfir"));
        const values: Values = parent
            ? {
                  ...DEFAULTS,
                  parent_id: parent.id,
                  country: parent.country,
                  language: parent.language,
                  due_days: String(parent.due_days),
                  final_due_days: String(parent.final_due_days),
                  currency: parent.currency,
                  create_claim: parent.create_claim,
                  send_electronic_invoices: parent.send_electronic_invoices,
                  email: parent.email ?? "",
              }
            : DEFAULTS;
        render_form(res, all, null, values);
    }),
);

router.post(
    "/",
    component("customers"),
    h(async (req, res) => {
        const all = await list_customers();
        const { values, errors, input } = read_customer(req, res, all);
        if (Object.keys(errors).length) return render_form(res, all, null, values, errors);
        try {
            const customer = await create_customer(input);
            res.redirect(res.locals.url(`${res.locals.customers_base}/${customer.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateKennitalaError)) throw err;
            render_form(res, all, null, values, { kennitala: res.locals.t.portal.customers.errors.kennitala_exists });
        }
    }),
);

router.get(
    "/:id",
    component("customers"),
    h(async (req, res, next) => {
        const customer = await get_customer(req.params.id as string);
        if (!customer) return next();

        const group = query(req, "samstaeda") === "1";
        const [all, links, contacts] = await Promise.all([list_customers(), list_links({ customer_id: customer.id }), list_contacts()]);
        const contact_by_id = new Map(contacts.map((c) => [c.id, c]));
        const ids = group ? descendant_ids(all, customer.id) : new Set([customer.id]);
        const invoices = await list_invoices({ customer_ids: ids });
        const by_id = new Map(all.map((c) => [c.id, c]));
        const linked = new Set(links.map((l) => l.contact_id));

        res.render("portal/customers/customer", {
            customer,
            person: !!customer.kennitala && !is_company(customer.kennitala),
            ancestors: ancestors(all, customer),
            subsidiaries: all.filter((c) => c.parent_id === customer.id),
            contacts: links.map((l) => ({ ...l, contact: contact_by_id.get(l.contact_id)! })).filter((l) => l.contact),
            other_contacts: contacts.filter((c) => !linked.has(c.id)),
            invoices: invoices.slice(0, 20).map((i) => ({ ...i, customer: by_id.get(i.customer_id) })),
            invoice_count: invoices.length,
            outstanding: outstanding(invoices.filter((i) => ids.has(i.customer_id))),
            group,
            has_group: all.some((c) => c.parent_id === customer.id),
            payday_configured: await payday_configured(),
            link_errors: {},
        });
    }),
);

router.get(
    "/:id/breyta",
    component("customers"),
    h(async (req, res, next) => {
        const all = await list_customers();
        const customer = all.find((c) => c.id === req.params.id);
        if (!customer) return next();
        render_form(res, all, customer, values_of(customer));
    }),
);

router.post(
    "/:id",
    component("customers"),
    h(async (req, res, next) => {
        const all = await list_customers();
        const customer = all.find((c) => c.id === req.params.id);
        if (!customer) return next();
        const { values, errors, input } = read_customer(req, res, all, customer.id);
        if (Object.keys(errors).length) return render_form(res, all, customer, values, errors);
        try {
            await update_customer(customer.id, input);
            res.redirect(res.locals.url(`${res.locals.customers_base}/${customer.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateKennitalaError)) throw err;
            render_form(res, all, customer, values, { kennitala: res.locals.t.portal.customers.errors.kennitala_exists });
        }
    }),
);

router.post(
    "/:id/geymsla",
    h(async (req, res) => {
        await set_archived(req.params.id as string, text(req, "archived", 1) === "1");
        res.redirect(res.locals.url(`${res.locals.customers_base}/${req.params.id}`));
    }),
);

router.post(
    "/:id/eyda",
    component("customers"),
    h(async (req, res, next) => {
        const customer = await get_customer(req.params.id as string);
        if (!customer) return next();
        if (await delete_customer(customer.id)) return res.redirect(res.locals.url(res.locals.customers_base));
        res.status(409).render("portal/customers/blocked", { customer, message: res.locals.t.portal.customers.errors.has_invoices });
    }),
);

/** Connect an existing contact, or create a new one and connect it. */
router.post(
    "/:id/tengilidir",
    h(async (req, res, next) => {
        const customer = await get_customer(req.params.id as string);
        if (!customer) return next();
        const role = optional(text(req, "role", 100));
        const billing = checked(req, "billing");

        let contact_id = text(req, "contact_id", 40);
        if (!contact_id || contact_id === "__new__") {
            const name = text(req, "name", 200);
            const email = text(req, "email", 200);
            if (!name || (email && !EMAIL.test(email))) {
                // Nothing usable typed in: back to the page (the form keeps nothing, but nothing was lost either).
                return res.redirect(res.locals.url(`${res.locals.customers_base}/${customer.id}#tengilidir`));
            }
            const contact = await create_contact({ name, email: optional(email), phone: optional(text(req, "phone", 40)), title: optional(text(req, "title", 100)), notes: null });
            contact_id = contact.id;
        } else if (!(await get_contact(contact_id))) {
            return res.redirect(res.locals.url(`${res.locals.customers_base}/${customer.id}#tengilidir`));
        }

        await link_contact(customer.id, contact_id, role, billing);
        res.redirect(res.locals.url(`${res.locals.customers_base}/${customer.id}#tengilidir`));
    }),
);

router.post(
    "/:id/tengilidir/:cid/aftengja",
    h(async (req, res) => {
        await unlink_contact(req.params.id as string, req.params.cid as string);
        const back = text(req, "aftur", 300);
        res.redirect(back.startsWith(res.locals.url(res.locals.customers_base)) ? back : res.locals.url(`${res.locals.customers_base}/${req.params.id}#tengilidir`));
    }),
);

export const customers_component = router;
