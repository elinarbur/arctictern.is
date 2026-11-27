import { deploy_env } from "@/src/portal/auth/deploy-env";
import { db, is_id, new_id, Prisma } from "@arctictern/db";
import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";
import { randomBytes, randomUUID } from "crypto";

/**
 * Read/write access to payment links and payment attempts, for the staff portal, the CLI and the checkout.
 *
 * Outside production with no DATABASE_URL, everything runs against an in-memory set of sample data instead
 * (DEMO_MODE), so the portal and checkout can be worked on without Postgres. Changes there last until restart.
 * "Outside production" follows DEPLOY_ENV (src/portal/auth/deploy-env.ts), so a staging container gets it too.
 */
export const demo_mode = () => deploy_env() !== "production" && !process.env.DATABASE_URL;

export type LinkStatus = "open" | "paid" | "expired";

export type LinkRecord = {
    id: string;
    /** The public, unguessable part of the payment page URL: /greida/<token>. */
    token: string;
    title: string;
    description: string | null;
    amount: number;
    currency: Currency;
    reference: string | null;
    email: string | null;
    expires_at: Date | null;
    paid_at: Date | null;
    created_at: Date;
};

export type PaymentStatus =
    | "CHALLENGE"
    | "AUTHENTICATED"
    | "AUTHORIZED"
    | "AUTHENTICATION_FAILED"
    | "DECLINED"
    | "FAILED";

export type PaymentRecord = {
    id: string;
    payable_kind: string;
    payable_id: string;
    payment_link_id: string | null;
    status: PaymentStatus;
    amount: number;
    currency: Currency;
    merchant_reference: string;
    email: string;
    customer: { first_name?: string; last_name?: string } | null;
    card_brand: string | null;
    verifone_transaction_id: string | null;
    error: string | null;
    created_at: Date;
    /** What the processor (Verifone/acquirer) said about the authorisation, when there is one. */
    processor: ProcessorDetails;
};

export type ProcessorDetails = {
    response_code: string | null;
    transaction_id: string | null;
    /** Acquirer reference: the RRN, or Verifone's `reference` when there is no RRN. */
    reference: string | null;
    authorization_code: string | null;
};

export type AttachmentKind = "INVOICE" | "RECEIPT" | "OTHER";

export type AttachmentMeta = {
    id: string;
    kind: AttachmentKind;
    filename: string;
    content_type: string;
    size: number;
    payment_link_id: string | null;
    payment_id: string | null;
    created_at: Date;
};

/** Reads the processor fields out of the stored Verifone transaction response. */
const processor_details = (response: unknown, transaction_id: string | null): ProcessorDetails => {
    const r = (response && typeof response === "object" ? response : {}) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);
    return {
        response_code: s(r.reason_code),
        transaction_id: s(r.id) ?? transaction_id,
        // Only what the processor gave us; a made-up reference would just confuse whoever looks it up.
        reference: s(r.rrn) ?? s(r.reference),
        authorization_code: s(r.authorization_code),
    };
};

export type NewLink = {
    title: string;
    description?: string | null;
    amount: number;
    currency: Currency;
    reference?: string | null;
    email?: string | null;
    expires_at?: Date | null;
};

export const link_status = (link: Pick<LinkRecord, "paid_at" | "expires_at">, now = new Date()): LinkStatus =>
    link.paid_at ? "paid" : link.expires_at && link.expires_at <= now ? "expired" : "open";

/** Link tokens are the only thing protecting a payment page, so keep them long and random. */
export const LINK_TOKEN = /^[A-Za-z0-9]{16,64}$/;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export const new_link_token = (length = 20) =>
    Array.from(randomBytes(length), (b) => ALPHABET[b % ALPHABET.length]).join("");

/** "49.90" EUR -> 4990, "129000" ISK -> 129000. null if it isn't a valid positive amount for the currency. */
export const parse_amount = (input: string, currency: Currency) => {
    const exponent = CURRENCY_EXPONENT[currency];
    const normalised = input.trim().replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
    if (!/^\d+(\.\d+)?$/.test(normalised)) return null;
    const [whole, fraction = ""] = normalised.split(".");
    if (fraction.length > exponent) return null;
    const amount = Number(whole) * 10 ** exponent + Number(fraction.padEnd(exponent, "0") || 0);
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
};

const PAYMENT_SELECT = {
    id: true,
    payable_kind: true,
    payable_id: true,
    payment_link_id: true,
    status: true,
    amount: true,
    currency: true,
    merchant_reference: true,
    email: true,
    customer: true,
    card_brand: true,
    verifone_transaction_id: true,
    verifone_response: true,
    error: true,
    created_at: true,
} satisfies Prisma.PaymentSelect;

const ATTACHMENT_META = {
    id: true,
    kind: true,
    filename: true,
    content_type: true,
    size: true,
    payment_link_id: true,
    payment_id: true,
    created_at: true,
} satisfies Prisma.AttachmentSelect;

/** A one-page PDF with a few lines of text, for the sample data's attachments. */
const sample_pdf = (lines: string[]) => {
    const esc = (s: string) => s.replace(/[\\()]/g, "\\$&");
    const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 16 : 11} Tf 56 ${780 - i * 22} Td (${esc(l)}) Tj ET`).join("\n");
    const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        `<< /Length ${Buffer.byteLength(text, "latin1")} >>\nstream\n${text}\nendstream`,
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [];
    objects.forEach((o, i) => {
        offsets.push(Buffer.byteLength(pdf, "latin1"));
        pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf, "latin1");
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf, "latin1");
};

// ---- Demo data --------------------------------------------------------------------------------

const demo = (() => {
    let links: LinkRecord[] | null = null;
    let payments: PaymentRecord[] = [];
    let attachments: (AttachmentMeta & { data: Buffer })[] = [];

    const ago = (days: number, hours = 0) => new Date(Date.now() - (days * 24 + hours) * 3600_000);

    const seed = () => {
        const make = (l: Partial<LinkRecord> & Pick<LinkRecord, "title" | "amount">, created: number): LinkRecord => ({
            id: new_id("payment_link"),
            token: new_link_token(),
            description: null,
            currency: "ISK",
            reference: null,
            email: null,
            expires_at: null,
            paid_at: null,
            ...l,
            created_at: ago(created),
        });

        links = [
            make({ title: "Ráðgjöf, nóvember 2026", description: "12 klst. ráðgjöf vegna netkerfis", amount: 129000, reference: "AT-2026-118", email: "jon@daemi.is" }, 1),
            make({ title: "Uppsetning á þráðlausu neti", amount: 348500, reference: "AT-2026-117", paid_at: ago(2, 3) }, 4),
            make({ title: "Hýsing 2027", description: "Árgjald fyrir sýndarþjón", amount: 59000, reference: "AT-2026-116" }, 5),
            make({ title: "Neyðarútkall 14. nóv.", amount: 42000, paid_at: ago(9) }, 12),
            make({ title: "Hosting renewal", amount: 49900, currency: "EUR", reference: "AT-2026-112", paid_at: ago(15) }, 18),
            make({ title: "Netbúnaður, Ubiquiti", amount: 187990, reference: "AT-2026-108", expires_at: ago(3) }, 33),
            make({ title: "Ráðgjöf, október 2026", amount: 96000, reference: "AT-2026-104", paid_at: ago(30) }, 36),
        ];

        let stan = 157449;
        const pay = (link: LinkRecord, status: PaymentStatus, days: number, extra: Partial<PaymentRecord> = {}): PaymentRecord => {
            const created_at = ago(days, 1);
            const authorised = status === "AUTHORIZED" || status === "DECLINED";
            const transaction_id = authorised ? randomUUID() : null;
            const this_stan = stan++;
            const response = authorised
                ? {
                      id: transaction_id,
                      reason_code: status === "AUTHORIZED" ? "0000" : "0051",
                      stan: String(this_stan),
                      // Declines in the sample data have no RRN, to show how a missing reference looks.
                      rrn: status === "AUTHORIZED" ? `6330${String(this_stan).padStart(8, "0")}` : undefined,
                      authorization_code: status === "AUTHORIZED" ? String(100000 + Math.floor(Math.random() * 900000)) : undefined,
                  }
                : null;

            return {
                id: new_id("payment"),
                payable_kind: "link",
                payable_id: link.token,
                payment_link_id: link.id,
                status,
                amount: link.amount,
                currency: link.currency,
                merchant_reference: link.reference ?? link.id,
                email: "greidandi@daemi.is",
                customer: { first_name: "Guðrún", last_name: "Jónsdóttir" },
                card_brand: "Visa",
                verifone_transaction_id: transaction_id,
                error: null,
                created_at,
                processor: processor_details(response, transaction_id),
                ...extra,
            };
        };

        payments = [
            pay(links[1], "DECLINED", 2, { error: "DECLINED 0051 Insufficient funds", card_brand: "MasterCard" }),
            pay(links[1], "AUTHORIZED", 2, { email: "sigga@fyrirtaeki.is", customer: { first_name: "Sigríður", last_name: "Ólafsdóttir" } }),
            pay(links[0], "AUTHENTICATION_FAILED", 0, { error: "3DS challenge abandoned" }),
            pay(links[3], "AUTHORIZED", 9, { email: "olafur@daemi.is", customer: { first_name: "Ólafur", last_name: "Pálsson" }, card_brand: "MasterCard" }),
            pay(links[4], "AUTHORIZED", 15, { email: "anna@example.com", customer: { first_name: "Anna", last_name: "Smith" } }),
            pay(links[6], "AUTHORIZED", 30),
        ];

        const file = (kind: AttachmentKind, filename: string, lines: string[], owner: { link?: LinkRecord; payment?: PaymentRecord }) => {
            const data = sample_pdf(lines);
            attachments.push({
                id: new_id("attachment"),
                kind,
                filename,
                content_type: "application/pdf",
                size: data.length,
                payment_link_id: owner.link?.id ?? null,
                payment_id: owner.payment?.id ?? null,
                created_at: owner.payment?.created_at ?? owner.link?.created_at ?? new Date(),
                data,
            });
        };

        // Invoices uploaded with some links, and receipts for the successful payments on them.
        for (const [link, number] of [[links[1], "AT-2026-117"], [links[0], "AT-2026-118"], [links[6], "AT-2026-104"]] as const) {
            file("INVOICE", `Reikningur ${number}.pdf`, [`Reikningur ${number}`, "Arctic Tern ehf.", "Synigogn (sample data)"], { link });
        }
        for (const p of payments.filter((p) => p.status === "AUTHORIZED")) {
            file("RECEIPT", `Kvittun ${p.merchant_reference}.pdf`, [`Kvittun ${p.merchant_reference}`, "Arctic Tern ehf.", "Synigogn (sample data)"], { payment: p });
        }
    };

    const all = () => {
        if (!links) seed();
        return { links: links!, payments, attachments };
    };

    return { all };
})();

// ---- Queries ----------------------------------------------------------------------------------

const by_newest = <T extends { created_at: Date }>(a: T, b: T) => +b.created_at - +a.created_at;

export const list_links = async (): Promise<LinkRecord[]> => {
    if (demo_mode()) return [...demo.all().links].sort(by_newest);
    return db().paymentLink.findMany({ orderBy: { created_at: "desc" } });
};

export const get_link = async (id: string): Promise<LinkRecord | null> => {
    if (!is_id(id, "payment_link")) return null;
    if (demo_mode()) return demo.all().links.find((l) => l.id === id) ?? null;
    return db().paymentLink.findUnique({ where: { id } });
};

/** The link a payment page URL (/greida/<token>) belongs to. */
export const get_link_by_token = async (token: string): Promise<LinkRecord | null> => {
    if (!LINK_TOKEN.test(token)) return null;
    if (demo_mode()) return demo.all().links.find((l) => l.token === token) ?? null;
    return db().paymentLink.findUnique({ where: { token } });
};

export const create_link = async (input: NewLink): Promise<LinkRecord> => {
    const data = {
        id: new_id("payment_link"),
        token: new_link_token(),
        title: input.title,
        description: input.description || null,
        amount: input.amount,
        currency: input.currency,
        reference: input.reference || null,
        email: input.email || null,
        expires_at: input.expires_at ?? null,
    };

    if (demo_mode()) {
        const link: LinkRecord = { ...data, paid_at: null, created_at: new Date() };
        demo.all().links.push(link);
        return link;
    }

    return db().paymentLink.create({ data });
};

/** Close a link early: it shows as expired and can no longer be paid. Paid links are left alone. */
export const expire_link = async (id: string) => {
    const now = new Date();
    if (demo_mode()) {
        const link = demo.all().links.find((l) => l.id === id);
        if (link && !link.paid_at) link.expires_at = now;
        return;
    }
    await db().paymentLink.updateMany({ where: { id, paid_at: null }, data: { expires_at: now } });
};

export const list_payments = async (filter: { link_id?: string; limit?: number } = {}): Promise<PaymentRecord[]> => {
    if (demo_mode()) {
        return demo
            .all()
            .payments.filter((p) => !filter.link_id || p.payment_link_id === filter.link_id)
            .sort(by_newest)
            .slice(0, filter.limit ?? Infinity);
    }

    const rows = await db().payment.findMany({
        where: filter.link_id ? { payment_link_id: filter.link_id } : undefined,
        orderBy: { created_at: "desc" },
        take: filter.limit,
        select: PAYMENT_SELECT,
    });

    return rows.map(({ verifone_response, ...p }) => ({
        ...p,
        customer: p.customer as PaymentRecord["customer"],
        processor: processor_details(verifone_response, p.verifone_transaction_id),
    }));
};

// ---- Attachments ------------------------------------------------------------------------------

/** Attachment metadata (no file contents) for some links and/or payments. */
export const list_attachments = async (filter: { link_ids?: string[]; payment_ids?: string[] }): Promise<AttachmentMeta[]> => {
    const link_ids = filter.link_ids ?? [];
    const payment_ids = filter.payment_ids ?? [];
    if (!link_ids.length && !payment_ids.length) return [];

    if (demo_mode()) {
        return demo
            .all()
            .attachments.filter(
                (a) =>
                    (a.payment_link_id && link_ids.includes(a.payment_link_id)) ||
                    (a.payment_id && payment_ids.includes(a.payment_id)),
            )
            .map(({ data, ...meta }) => meta);
    }

    return db().attachment.findMany({
        where: { OR: [{ payment_link_id: { in: link_ids } }, { payment_id: { in: payment_ids } }] },
        orderBy: { created_at: "asc" },
        select: ATTACHMENT_META,
    });
};

export const get_attachment = async (id: string) => {
    if (!is_id(id, "attachment")) return null;
    if (demo_mode()) return demo.all().attachments.find((a) => a.id === id) ?? null;
    const row = await db().attachment.findUnique({ where: { id } });
    return row ? { ...row, data: Buffer.from(row.data) } : null;
};

export const add_attachment = async (input: {
    kind: AttachmentKind;
    filename: string;
    content_type: string;
    data: Buffer;
    payment_link_id?: string;
    payment_id?: string;
}): Promise<AttachmentMeta> => {
    const meta = {
        kind: input.kind,
        filename: input.filename,
        content_type: input.content_type,
        size: input.data.length,
        payment_link_id: input.payment_link_id ?? null,
        payment_id: input.payment_id ?? null,
    };

    if (demo_mode()) {
        const row = { id: new_id("attachment"), ...meta, created_at: new Date(), data: input.data };
        demo.all().attachments.push(row);
        const { data, ...rest } = row;
        return rest;
    }

    return db().attachment.create({ data: { id: new_id("attachment"), ...meta, data: new Uint8Array(input.data) }, select: ATTACHMENT_META });
};

/** Paid totals are per currency, since they can't be summed across currencies. */
export const payment_stats = async () => {
    const now = Date.now();
    const links = await list_links();
    const payments = await list_payments();
    const since = (days: number) => new Date(now - days * 24 * 3600_000);

    const open = links.filter((l) => link_status(l) === "open");
    const paid_30d = payments.filter((p) => p.status === "AUTHORIZED" && p.created_at >= since(30));
    const failed_7d = payments.filter(
        (p) => ["DECLINED", "FAILED", "AUTHENTICATION_FAILED"].includes(p.status) && p.created_at >= since(7),
    );

    const totals = (rows: { amount: number; currency: Currency }[]) => {
        const by: Partial<Record<Currency, number>> = {};
        for (const r of rows) by[r.currency] = (by[r.currency] ?? 0) + r.amount;
        return Object.entries(by).map(([currency, amount]) => ({ currency: currency as Currency, amount: amount! }));
    };

    return {
        open_count: open.length,
        open_totals: totals(open),
        paid_count: paid_30d.length,
        paid_totals: totals(paid_30d),
        failed_count: failed_7d.length,
    };
};
