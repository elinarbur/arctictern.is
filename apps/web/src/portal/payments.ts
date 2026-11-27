import { contract_for_currency } from "@/src/settings/store";
import {
    add_attachment,
    create_link,
    expire_link,
    get_attachment,
    get_link,
    link_status,
    list_attachments,
    list_links,
    list_payments,
    parse_amount,
    payment_stats,
    type AttachmentMeta,
    type LinkStatus,
    type PaymentRecord,
} from "@/src/payments/store";
import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";
import { portal_component } from "@/src/portal/component";
import express, { NextFunction, Request, Response } from "express";
import multer from "multer";
import path from "path";

/** The Payments component of the staff portal, mounted at /bakvinnsla/greidslur. */

const component = portal_component(
    "payments",
    "/greidslur",
    [
        { key: "overview", path: "" },
        { key: "links", path: "/hlekkir" },
        { key: "payments", path: "/faerslur" },
    ],
    (t) => t.portal.payments.nav,
);

const CURRENCIES = Object.keys(CURRENCY_EXPONENT) as Currency[];
const FILTERS = ["all", "open", "paid", "expired"] as const;
const MAX_UPLOAD_MB = 10;

/** Payments with their link's title and the attachments that belong with them (link invoices + own receipts). */
const with_details = async (payments: PaymentRecord[]) => {
    const links = await list_links();
    const titles = new Map(links.map((l) => [l.id, l.title]));
    const link_ids = [...new Set(payments.map((p) => p.payment_link_id).filter((id): id is string => !!id))];
    const attachments = await list_attachments({ link_ids, payment_ids: payments.map((p) => p.id) });

    const by = (key: "payment_link_id" | "payment_id", id: string | null) =>
        id ? attachments.filter((a: AttachmentMeta) => a[key] === id) : [];

    return payments.map((p) => ({
        ...p,
        link_title: p.payment_link_id ? titles.get(p.payment_link_id) ?? null : null,
        attachments: [...by("payment_link_id", p.payment_link_id), ...by("payment_id", p.id)],
    }));
};

const router = express.Router();

router.get("/", component("overview"), async (req, res, next) => {
    try {
        const [stats, links, payments] = await Promise.all([payment_stats(), list_links(), list_payments({ limit: 8 })]);

        return res.render("portal/payments/overview", {
            stats,
            open_links: links.filter((l) => link_status(l) === "open").slice(0, 6),
            payments: await with_details(payments),
        });
    } catch (err) {
        next(err);
    }
});

router.get("/hlekkir", component("links"), async (req, res, next) => {
    try {
        const filter = FILTERS.find((f) => f === req.query.stada) ?? "all";
        const links = (await list_links()).map((l) => ({ ...l, status: link_status(l) }));
        const counts = Object.fromEntries(
            FILTERS.map((f) => [f, f === "all" ? links.length : links.filter((l) => l.status === f).length]),
        );

        return res.render("portal/payments/links", {
            filter,
            filters: FILTERS,
            counts,
            links: filter === "all" ? links : links.filter((l) => l.status === (filter as LinkStatus)),
        });
    } catch (err) {
        next(err);
    }
});

// Errors re-render the form with 200, since htmx (hx-boost) doesn't swap in 4xx responses by default.
const render_form = (res: Response, values: Record<string, string> = {}, errors: Record<string, string> = {}) =>
    res.render("portal/payments/link-new", {
        values: { currency: "ISK", ...values },
        errors,
        currencies: CURRENCIES,
        max_upload_mb: MAX_UPLOAD_MB,
    });

router.get("/hlekkir/nyr", component("links"), (req, res) => render_form(res));

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 20 },
});

/** multer's errors (file too large, unexpected field) become a form error instead of a 500. */
const invoice_upload = (req: Request, res: Response, next: NextFunction) =>
    upload.single("invoice")(req, res, (err: unknown) => {
        res.locals.upload_error = err ? String((err as Error).message ?? err) : null;
        next();
    });

/** "Reikningur 1042.pdf" -> safe for Content-Disposition and logs; always ends in .pdf. */
const clean_filename = (name: string) => {
    const base = path.basename(name).replace(/[\u0000-\u001f\u007f"\\/]/g, "").trim().slice(0, 120) || "skjal";
    return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
};

router.post("/hlekkir", component("links"), invoice_upload, async (req, res, next) => {
    const field = (k: string, max: number) => (typeof req.body?.[k] === "string" ? req.body[k].trim().slice(0, max) : "");
    const values = {
        title: field("title", 120),
        description: field("description", 200),
        amount: field("amount", 20),
        currency: field("currency", 3),
        reference: field("reference", 50),
        email: field("email", 254),
        expires: field("expires", 10),
    };

    const e = res.locals.t.portal.payments.form.errors;
    const errors: Record<string, string> = {};
    const currency = CURRENCIES.find((c) => c === values.currency);
    const amount = currency ? parse_amount(values.amount, currency) : null;

    if (!values.title) errors.title = e.required;
    if (!currency) errors.currency = e.required;
    if (!values.amount) errors.amount = e.required;
    else if (amount === null) errors.amount = e.amount;
    if (values.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = e.email;

    // A date input gives YYYY-MM-DD; the link stays valid through the end of that day (Iceland is UTC all year).
    let expires_at: Date | null = null;
    if (values.expires) {
        expires_at = /^\d{4}-\d{2}-\d{2}$/.test(values.expires) ? new Date(`${values.expires}T23:59:59Z`) : null;
        if (!expires_at || isNaN(+expires_at) || expires_at <= new Date()) errors.expires = e.expires;
    }

    // Only real PDFs: check the file's own header, not just what the browser claims.
    const file = req.file;
    if (res.locals.upload_error || (file && file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-")) {
        errors.invoice = e.file;
    }

    if (Object.keys(errors).length) {
        return render_form(res, values, errors);
    }

    try {
        const link = await create_link({
            title: values.title,
            description: values.description,
            amount: amount!,
            currency: currency!,
            reference: values.reference,
            email: values.email,
            expires_at,
        });

        if (file) {
            await add_attachment({
                kind: "INVOICE",
                filename: clean_filename(file.originalname),
                content_type: "application/pdf",
                data: file.buffer,
                payment_link_id: link.id,
            });
        }

        return res.redirect(303, res.locals.url(`${res.locals.component_base}/hlekkir/${link.id}?nyr=1`));
    } catch (err) {
        next(err);
    }
});

router.get("/hlekkir/:id", component("links"), async (req, res, next) => {
    try {
        const link = await get_link(String(req.params.id));
        if (!link) return next();

        return res.render("portal/payments/link", {
            link: { ...link, status: link_status(link) },
            payments: await with_details(await list_payments({ link_id: link.id })),
            attachments: await list_attachments({ link_ids: [link.id] }),
            just_created: req.query.nyr === "1",
            card_contract: await contract_for_currency(link.currency),
        });
    } catch (err) {
        next(err);
    }
});

router.post("/hlekkir/:id/loka", component("links"), async (req, res, next) => {
    try {
        const link = await get_link(String(req.params.id));
        if (!link) return next();

        await expire_link(link.id);
        return res.redirect(303, res.locals.url(`${res.locals.component_base}/hlekkir/${link.id}`));
    } catch (err) {
        next(err);
    }
});

router.get("/faerslur", component("payments"), async (req, res, next) => {
    try {
        return res.render("portal/payments/payments", {
            payments: await with_details(await list_payments({ limit: 200 })),
        });
    } catch (err) {
        next(err);
    }
});

/** Attachment download. Shown inline (PDFs open in the browser), never sniffed as anything else. */
router.get("/vidhengi/:id", async (req, res, next) => {
    try {
        const file = await get_attachment(String(req.params.id));
        if (!file) return next();

        res.setHeader("Content-Type", file.content_type);
        res.setHeader("Content-Length", String(file.data.length));
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader(
            "Content-Disposition",
            `inline; filename="${file.filename.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        );
        return res.end(file.data);
    } catch (err) {
        next(err);
    }
});

export const payments_component = router;
