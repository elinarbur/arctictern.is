import { check_digit } from "@/src/billing/kennitala";
import { invoice_totals, line_amounts } from "@/src/billing/money";
import {
    add_days,
    today,
    type ContactRecord,
    type CustomerRecord,
    type InvoiceRecord,
    type LineInput,
    type LinkRecord,
} from "@/src/billing/types";
import type { Currency } from "@/src/payments/types";
import { new_id } from "@arctictern/db";
import { randomBytes } from "crypto";

/**
 * In-memory customers, contacts and invoices for demo mode (no DATABASE_URL outside production, as for payments).
 * Seeded on first use; changes last until the server restarts.
 */

export type BillingData = {
    customers: CustomerRecord[];
    contacts: ContactRecord[];
    links: LinkRecord[];
    invoices: InvoiceRecord[];
    next_customer_number: number;
};

/** A valid kennitala from a date part ("470110"), trying sequence numbers until the check digit works. */
const kt = (date: string, century = "0") => {
    for (let seq = 20; seq < 100; seq++) {
        const c = check_digit(date + seq);
        if (c !== null) return `${date}${seq}${c}${century}`;
    }
    throw new Error("no kennitala");
};

const seed = (): BillingData => {
    const now = Date.now();
    const ago = (days: number) => new Date(now - days * 86400_000);
    let number = 1001;

    const customer = (fields: Partial<CustomerRecord> & Pick<CustomerRecord, "name">, days: number): CustomerRecord => ({
        id: new_id("customer"),
        number: number++,
        kennitala: null,
        vat_number: null,
        email: null,
        phone: null,
        address: null,
        zip_code: null,
        city: null,
        country: "IS",
        language: "is",
        parent_id: null,
        due_days: 0,
        final_due_days: 14,
        currency: "ISK",
        create_claim: false,
        send_electronic_invoices: false,
        invoice_notes: null,
        notes: null,
        archived_at: null,
        payday_id: null,
        payday_synced_at: null,
        created_at: ago(days),
        updated_at: ago(days),
        ...fields,
    });

    const nordurljos = customer(
        {
            name: "Norðurljós hf.",
            kennitala: kt("470110"),
            vat_number: "104512",
            email: "reikningar@nordurljos.is",
            phone: "5501200",
            address: "Borgartúni 26",
            zip_code: "105",
            city: "Reykjavík",
            final_due_days: 30,
            create_claim: true,
            send_electronic_invoices: true,
            notes: "Móðurfélag. Reikningar dótturfélaga fara á sama bókhald.",
        },
        200,
    );
    const fjarskipti = customer(
        {
            name: "Norðurljós Fjarskipti ehf.",
            kennitala: kt("620315"),
            vat_number: "118830",
            email: "reikningar@nordurljos.is",
            address: "Borgartúni 26",
            zip_code: "105",
            city: "Reykjavík",
            parent_id: nordurljos.id,
            final_due_days: 30,
            create_claim: true,
            send_electronic_invoices: true,
        },
        180,
    );
    const gagnaver = customer(
        {
            name: "Norðurljós Gagnaver ehf.",
            kennitala: kt("531019"),
            email: "reikningar@nordurljos.is",
            address: "Ásbrú 7",
            zip_code: "262",
            city: "Reykjanesbær",
            parent_id: nordurljos.id,
            final_due_days: 30,
            create_claim: true,
        },
        150,
    );
    const lundi = customer(
        {
            name: "Hótel Lundi ehf.",
            kennitala: kt("690806"),
            vat_number: "93311",
            email: "bokhald@hotellundi.is",
            phone: "4812300",
            address: "Strandvegi 12",
            zip_code: "900",
            city: "Vestmannaeyjar",
            create_claim: true,
        },
        120,
    );
    const isbjorn = customer(
        {
            name: "Fiskvinnslan Ísbjörn ehf.",
            kennitala: kt("450298"),
            email: "skrifstofa@isbjorn.is",
            address: "Sindragötu 4",
            zip_code: "400",
            city: "Ísafjörður",
            final_due_days: 10,
            invoice_notes: "Vinsamlegast vísið í pöntunarnúmer.",
        },
        90,
    );
    const fjord = customer(
        {
            name: "Nordic Fjord Data AS",
            vat_number: "NO 923 456 789 MVA",
            email: "invoices@fjorddata.no",
            address: "Strandkaien 3",
            zip_code: "5013",
            city: "Bergen",
            country: "NO",
            language: "en",
            currency: "EUR",
            final_due_days: 30,
        },
        60,
    );
    const person = customer(
        {
            name: "Sigríður Jónsdóttir",
            kennitala: kt("120885", "9"),
            email: "sigga@example.is",
            address: "Lindargötu 8",
            zip_code: "101",
            city: "Reykjavík",
        },
        30,
    );
    const prent = customer(
        {
            name: "Gamla prentsmiðjan ehf.",
            kennitala: kt("411289", "9"),
            city: "Akureyri",
            archived_at: ago(40),
            notes: "Hætt starfsemi, sameinuð öðru félagi.",
        },
        400,
    );
    const customers = [nordurljos, fjarskipti, gagnaver, lundi, isbjorn, fjord, person, prent];

    const contact = (name: string, title: string | null, email: string | null, phone: string | null, days: number): ContactRecord => ({
        id: new_id("contact"),
        name,
        title,
        email,
        phone,
        notes: null,
        created_at: ago(days),
        updated_at: ago(days),
    });
    const gudrun = contact("Guðrún Sigurðardóttir", "Fjármálastjóri", "gudrun@nordurljos.is", "8401122", 200);
    const ari = contact("Ari Pétursson", "Kerfisstjóri", "ari@nordurljos.is", "8613344", 150);
    const helga = contact("Helga Björk Magnúsdóttir", "Hótelstjóri", "helga@hotellundi.is", "8995566", 120);
    const einar = contact("Einar Þór Halldórsson", "Bókari", "einar@isbjorn.is", null, 90);
    const ingrid = contact("Ingrid Hansen", "CFO", "ingrid.hansen@fjorddata.no", "+47 912 34 567", 60);
    const contacts = [gudrun, ari, helga, einar, ingrid];

    const link = (c: CustomerRecord, p: ContactRecord, role: string | null, billing: boolean): LinkRecord => ({
        customer_id: c.id,
        contact_id: p.id,
        role,
        billing,
        created_at: p.created_at,
    });
    const links = [
        link(nordurljos, gudrun, "Fjármál", true),
        link(fjarskipti, gudrun, "Fjármál", true),
        link(gagnaver, gudrun, "Fjármál", true),
        link(gagnaver, ari, "Tæknilegur tengiliður", false),
        link(fjarskipti, ari, "Tæknilegur tengiliður", false),
        link(lundi, helga, null, true),
        link(isbjorn, einar, "Bókhald", true),
        link(fjord, ingrid, "Accounts payable", true),
    ];

    const day0 = today();
    let local_number = 1;
    const invoice = (
        c: CustomerRecord,
        issued_days_ago: number | null,
        status: InvoiceRecord["status"],
        lines: LineInput[],
        extra: Partial<InvoiceRecord> = {},
        currency: Currency = c.currency,
    ): InvoiceRecord => {
        const invoice_date = add_days(day0, -(issued_days_ago ?? 0));
        const with_amounts = lines.map((l, i) => ({ id: new_id("invoice_line"), position: i + 1, ...l, ...line_amounts(l) }));
        const issued = issued_days_ago !== null && status !== "DRAFT";
        return {
            id: new_id("invoice"),
            number: issued ? local_number++ : null,
            number_source: issued ? "LOCAL" : null,
            status,
            customer_id: c.id,
            payor_id: null,
            description: null,
            reference: null,
            invoice_date,
            due_date: add_days(invoice_date, c.due_days),
            final_due_date: add_days(invoice_date, c.final_due_days),
            currency,
            create_claim: c.create_claim,
            send_email: true,
            ...invoice_totals(lines),
            issued_at: issued ? invoice_date : null,
            paid_date: null,
            payment_method: null,
            payday_payment_type_id: null,
            cancelled_date: null,
            pay_token: issued ? randomBytes(18).toString("base64url").replace(/[-_]/g, "x") : null,
            payday_id: null,
            payday_synced_at: null,
            payday_pending: false,
            payday_error: null,
            created_at: invoice_date,
            updated_at: invoice_date,
            lines: with_amounts,
            ...extra,
        };
    };
    const l = (description: string, quantity: number, unit_price: number, vat_percent = 24, extra: Partial<LineInput> = {}): LineInput => ({
        description,
        comment: null,
        sku: null,
        quantity,
        unit_price,
        vat_percent,
        discount_percent: 0,
        ...extra,
    });

    const invoices = [
        invoice(nordurljos, 75, "PAID", [l("Rekstur netkerfis, ágúst", 1, 450000), l("Ráðgjöf", 6, 19500)], {
            paid_date: add_days(day0, -50),
            payment_method: "Millifærsla",
            description: "Rekstrarþjónusta ágúst 2026",
        }),
        invoice(fjarskipti, 45, "SENT", [l("Rekstur netkerfis, september", 1, 320000), l("Útkall utan vinnutíma", 3, 29000)], {
            description: "Rekstrarþjónusta september 2026",
            payor_id: nordurljos.id,
        }),
        invoice(gagnaver, 20, "SENT", [l("Hýsing, rekkapláss (1/2 rekki)", 1, 185000), l("Raforka, kWst", 2140, 38), l("Uppsetning á netbúnaði", 4, 19500, 24, { discount_percent: 10 })], {
            reference: "PO-2026-118",
        }),
        invoice(lundi, 12, "SENT", [l("Vefhýsing, ársgjald", 1, 59900), l("Lén hotellundi.is", 1, 4990, 24, { sku: "DOMAIN-IS" })]),
        invoice(isbjorn, 40, "SENT", [l("Uppfærsla á eldvegg", 1, 145000), l("Ráðgjöf", 2.5, 19500)], { reference: "Pöntun 4471" }),
        invoice(fjord, 8, "SENT", [l("Network design workshop", 2, 120000, 0), l("Travel expenses", 1, 48000, 0)], { description: "Workshop, Bergen" }),
        invoice(person, 5, "PAID", [l("Uppsetning á heimaneti", 1, 24900)], { paid_date: add_days(day0, -4), payment_method: "card" }),
        invoice(isbjorn, 100, "CANCELLED", [l("Ráðgjöf", 1, 19500)], { cancelled_date: add_days(day0, -99) }),
        invoice(nordurljos, null, "DRAFT", [l("Rekstur netkerfis, nóvember", 1, 450000), l("Ráðgjöf", 4, 19500)], {
            description: "Rekstrarþjónusta nóvember 2026",
        }),
        invoice(lundi, null, "DRAFT", [l("Þráðlaust net í gestaherbergi", 12, 15900)]),
    ];

    return { customers, contacts, links, invoices, next_customer_number: number };
};

let data: BillingData | null = null;

export const billing_demo = () => (data ??= seed());
