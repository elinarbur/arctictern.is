import { db, is_id, new_id, Prisma } from "@arctictern/db";
import { rate_limit_store } from "@/src/kv";
import { COUNTRY_CODES } from "@/src/payments/countries";
import { format_amount, type Payable } from "@/src/payments/types";
import {
    authorize,
    authorized,
    create_jwt,
    lookup,
    threeds_ok,
    validate_jwt,
    verifone_config,
    type ThreedsResult,
    type VerifoneConfig,
} from "@/src/payments/verifone";
import { createHash } from "crypto";
import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";

/**
 * Where a checkout gets the thing being paid for. Pay-by-link is one source (src/payments/links.ts);
 * pay-invoice-by-reference will be another, mounted with its own URL:
 *
 *   pages.use("/greida/reikningur/:id", checkout_router(invoice_payments));   // src/billing/checkout.ts
 *   pages.use("/greida/:id", checkout_router(payment_links));
 */
export type PayableSource = {
    kind: Payable["kind"];
    resolve(id: string, req: Request): Promise<Payable | null>;
    /** Extra columns to set on a Payment row for this payable (its relation). */
    payment_relation(id: string): Partial<Prisma.PaymentUncheckedCreateInput> | Promise<Partial<Prisma.PaymentUncheckedCreateInput>>;
    /** Called in the same DB transaction that records a successful payment. */
    mark_paid(tx: Prisma.TransactionClient, id: string, at: Date): Promise<void>;
    /** Called after that transaction has committed, for follow-up work that may fail (e.g. telling the books). */
    after_paid?(id: string): Promise<void>;
    /** Demo payables render but never reach Verifone or the database. */
    is_demo?(id: string): boolean;
};

/** Failed attempts allowed per payable per hour, on top of the per-IP limit. Slows down card testing. */
const MAX_ATTEMPTS_PER_HOUR = 10;

type Customer = {
    email: string;
    first_name: string;
    last_name: string;
    address: string;
    postal_code: string;
    city: string;
    country: string;
};

type ClientResult =
    | { next: "paid" }
    | { next: "challenge"; payment_id: string; acs_url: string; payload: string; transaction_id: string }
    | { next: "error"; error: "declined" | "authentication" | "generic" | "validation"; fields?: string[] };

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const parse_customer = (body: Record<string, unknown>) => {
    const name = str(body.name, 100).replace(/\s+/g, " ");
    // Cardholder name is one field; 3DS wants it split. "Jón Jónsson" -> Jón / Jónsson.
    const space = name.lastIndexOf(" ");
    const customer: Customer = {
        email: str(body.email, 254),
        first_name: space > 0 ? name.slice(0, space) : name,
        last_name: space > 0 ? name.slice(space + 1) : name,
        address: str(body.address, 50),
        postal_code: str(body.postal_code, 16),
        city: str(body.city, 50),
        country: str(body.country, 2).toUpperCase(),
    };

    const fields: string[] = [];
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) fields.push("email");
    if (!name) fields.push("name");
    if (!customer.address) fields.push("address");
    if (!customer.city) fields.push("city");
    if (!COUNTRY_CODES.includes(customer.country)) fields.push("country");

    return { customer, fields };
};

const fingerprint = (encrypted_card: string) => createHash("sha256").update(encrypted_card).digest("hex");

/** Only the 3DS fields the authorisation needs, from whichever response they came from. */
const pick_threeds = (r: ThreedsResult): ThreedsResult => {
    const keys: (keyof ThreedsResult)[] = [
        "eci_flag",
        "enrolled",
        "cavv",
        "cavv_algorithm",
        "xid",
        "pares_status",
        "signature_verification",
        "threeds_version",
        "ds_transaction_id",
        "error_no",
        "error_desc",
    ];
    const out: ThreedsResult = {};
    for (const k of keys) {
        if (r[k] !== undefined && r[k] !== null && r[k] !== "") out[k] = String(r[k]);
    }
    return out;
};

export const checkout_router = (source: PayableSource) => {
    const router = express.Router({ mergeParams: true });

    const api_limiter = rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 20,
        store: rate_limit_store(`checkout_${source.kind}`),
        passOnStoreError: true,
        standardHeaders: "draft-6",
        legacyHeaders: false,
        ipv6Subnet: 56,
        handler: (_req, res) => res.status(429).json({ next: "error", error: "generic" } satisfies ClientResult),
    });

    const no_store = (_req: Request, res: Response, next: () => void) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
        next();
    };

    router.use(no_store);

    // ---- Page --------------------------------------------------------------------------------

    router.get("/", async (req: Request<{ id: string }>, res: Response) => {
        let payable: Payable | null = null;
        let unavailable = false;

        try {
            payable = await source.resolve(req.params.id, req);
        } catch (err) {
            console.error("[checkout] resolving payable failed:", err);
            unavailable = true;
        }

        const demo = !!source.is_demo?.(req.params.id);
        const config = payable
            ? await verifone_config(payable.currency).catch((err) => {
                  console.error("[checkout] loading the Verifone config failed:", err);
                  return null;
              })
            : null;
        if (payable?.status === "open" && !demo && !config) {
            console.error(`[checkout] no Verifone contract takes ${payable.currency} (Bakvinnsla -> Stillingar -> Verifone)`);
            unavailable = true;
        }

        const lang: string = res.locals.lang;
        const region_names = new Intl.DisplayNames([lang === "is" ? "is" : "en"], { type: "region" });
        const countries = COUNTRY_CODES.map((code) => ({ code, name: region_names.of(code) ?? code })).sort((a, b) =>
            a.name.localeCompare(b.name, lang),
        );

        return res.status(payable || unavailable ? 200 : 404).render("pay/checkout", {
            payable,
            unavailable,
            demo,
            amount: payable ? format_amount(payable, lang) : null,
            paid_at: payable?.paid_at
                ? new Intl.DateTimeFormat(lang === "is" ? "is-IS" : "en-GB", {
                      dateStyle: "long",
                      timeStyle: "short",
                      timeZone: "Atlantic/Reykjavik",
                  }).format(payable.paid_at)
                : null,
            countries,
            // req.baseUrl is the full mount path including any /en prefix, so the client posts back to the right place.
            checkout_base: req.baseUrl,
            verifone_js_url: config?.verifone_js_url ?? "",
            songbird_url: config?.songbird_url ?? "",
            songbird_integrity: config?.songbird_integrity ?? "",
            card_capture_key: config?.card_capture_key ?? "",
        });
    });

    // ---- API used by static/js/checkout.js ----------------------------------------------------

    /** Loads the payable and the Verifone config for an API call, or answers the request itself and returns null. */
    const open_payable = async (req: Request<{ id: string }>, res: Response): Promise<{ payable: Payable; config: VerifoneConfig } | null> => {
        if (source.is_demo?.(req.params.id)) {
            res.json({ next: "error", error: "generic" } satisfies ClientResult);
            return null;
        }

        const payable = await source.resolve(req.params.id, req);
        const config = payable ? await verifone_config(payable.currency) : null;
        if (!payable || payable.status !== "open" || !config) {
            res.status(payable ? 409 : 404).json({ next: "error", error: "generic" } satisfies ClientResult);
            return null;
        }

        return { payable, config };
    };

    /** Step 1: a fresh Cardinal JWT for Songbird. */
    router.post("/3ds/jwt", api_limiter, async (req: Request<{ id: string }>, res: Response) => {
        try {
            if (source.is_demo?.(req.params.id)) {
                return res.json({ jwt: null });
            }

            const open = await open_payable(req, res);
            if (!open) return;
            const { payable, config } = open;

            return res.json({ jwt: await create_jwt(config) });
        } catch (err) {
            console.error("[checkout] jwt/create failed:", err);
            return res.status(502).json({ next: "error", error: "generic" } satisfies ClientResult);
        }
    });

    /** Authorise with Verifone and record the outcome. Used by both the frictionless and challenge paths. */
    const finish = async (
        config: VerifoneConfig,
        payable: Payable,
        payment_id: string,
        encrypted_card: string,
        card_brand: string | undefined,
        threeds: ThreedsResult,
        customer: Customer,
        req: Request,
    ): Promise<ClientResult> => {
        // Re-check right before charging, so two tabs can't both pay the same link.
        const fresh = await source.resolve(payable.id, req);
        if (!fresh || fresh.status !== "open") {
            await db().payment.update({
                where: { id: payment_id },
                data: { status: "FAILED", error: "Payable no longer open before authorisation" },
            });
            return { next: "error", error: "generic" };
        }

        try {
            const { response } = await authorize(config, {
                amount: payable.amount,
                currency_code: payable.currency,
                merchant_reference: payable.merchant_reference,
                sales_description: payable.title,
                encrypted_card,
                card_brand,
                threed_authentication: threeds,
                customer_ip: req.ip,
                user_agent: req.get("user-agent"),
                customer_details: {
                    first_name: customer.first_name,
                    last_name: customer.last_name,
                    email_address: customer.email,
                    billing: {
                        address_1: customer.address,
                        city: customer.city,
                        postal_code: customer.postal_code || undefined,
                        country: customer.country,
                    },
                },
            });

            const ok = authorized(response);
            const now = new Date();

            await db().$transaction(async (tx) => {
                await tx.payment.update({
                    where: { id: payment_id },
                    data: {
                        status: ok ? "AUTHORIZED" : "DECLINED",
                        verifone_transaction_id: response.id,
                        verifone_response: response as Prisma.InputJsonValue,
                        error: ok ? null : `${response.status} ${response.reason_code ?? ""} ${response.status_reason ?? ""}`.trim(),
                    },
                });

                if (ok) {
                    await source.mark_paid(tx, payable.id, now);
                }
            });

            if (ok && source.after_paid) {
                // The payment is recorded; a failure here is for staff to retry, not the payer's problem.
                await source.after_paid(payable.id).catch((err) => console.error(`[checkout] after_paid for ${source.kind} failed:`, err));
            }

            return ok ? { next: "paid" } : { next: "error", error: "declined" };
        } catch (err) {
            console.error(`[checkout] authorisation for payment ${payment_id} failed:`, err);
            await db().payment.update({
                where: { id: payment_id },
                data: { status: "FAILED", error: String((err as Error)?.message ?? err).slice(0, 1000) },
            });
            return { next: "error", error: "generic" };
        }
    };

    /** Step 2: 3DS lookup with the encrypted card. Either pays straight away (frictionless) or asks for a challenge. */
    router.post("/pay", api_limiter, async (req: Request<{ id: string }>, res: Response) => {
        try {
            const open = await open_payable(req, res);
            if (!open) return;
            const { payable, config } = open;

            const body = (req.body ?? {}) as Record<string, unknown>;
            const encrypted_card = str(body.encrypted_card, 20_000);
            const device_info_id = str(body.device_info_id, 200);
            const { customer, fields } = parse_customer(body);

            if (!encrypted_card || !device_info_id || fields.length > 0) {
                return res.status(400).json({ next: "error", error: "validation", fields } satisfies ClientResult);
            }

            const recent = await db().payment.count({
                where: {
                    payable_kind: source.kind,
                    payable_id: payable.id,
                    status: { not: "AUTHORIZED" },
                    created_at: { gt: new Date(Date.now() - 60 * 60 * 1000) },
                },
            });
            if (recent >= MAX_ATTEMPTS_PER_HOUR) {
                console.warn(`[checkout] too many attempts on ${source.kind} ${payable.id}`);
                return res.status(429).json({ next: "error", error: "generic" } satisfies ClientResult);
            }

            const browser = (body.browser ?? {}) as Record<string, unknown>;
            const result = await lookup(config, {
                amount: payable.amount,
                currency_code: payable.currency,
                merchant_reference: payable.merchant_reference,
                encrypted_card,
                device_info_id,
                email: customer.email,
                billing_first_name: customer.first_name,
                billing_last_name: customer.last_name,
                billing_address_1: customer.address,
                billing_city: customer.city,
                billing_postal_code: customer.postal_code || undefined,
                billing_country_code: customer.country,
                device_data_info: {
                    browser_javascript_enabled: true,
                    browser_java_enabled: false,
                    browser_header: req.get("accept"),
                    browser_language: str(browser.language, 8) || undefined,
                    browser_color_depth: str(String(browser.color_depth ?? ""), 2) || undefined,
                    browser_screen_height: str(String(browser.screen_height ?? ""), 6) || undefined,
                    browser_screen_width: str(String(browser.screen_width ?? ""), 6) || undefined,
                    browser_time_zone: str(String(browser.time_zone ?? ""), 5) || undefined,
                    user_agent: req.get("user-agent"),
                    ip_address: req.ip,
                },
            });

            const threeds = pick_threeds(result);
            const challenge = result.pares_status === "C" && !!result.acs_url && !!result.payload;
            const proceed = !challenge && threeds_ok(threeds);

            const payment = await db().payment.create({
                data: {
                    id: new_id("payment"),
                    payable_kind: source.kind,
                    payable_id: payable.id,
                    ...(await source.payment_relation(payable.id)),
                    status: challenge ? "CHALLENGE" : proceed ? "AUTHENTICATED" : "AUTHENTICATION_FAILED",
                    amount: payable.amount,
                    currency: payable.currency,
                    merchant_reference: payable.merchant_reference,
                    email: customer.email,
                    customer: customer as Prisma.InputJsonValue,
                    card_fingerprint: fingerprint(encrypted_card),
                    card_brand: result.card_brand ?? null,
                    threeds_authentication_id: result.authentication_id,
                    threeds_transaction_id: result.transaction_id ?? null,
                    threeds_result: threeds as Prisma.InputJsonValue,
                    error: challenge || proceed ? null : `3DS lookup: ${result.pares_status ?? "-"} ${result.error_desc ?? ""}`.trim(),
                },
            });

            if (challenge) {
                return res.json({
                    next: "challenge",
                    payment_id: payment.id,
                    acs_url: result.acs_url!,
                    payload: result.payload!,
                    transaction_id: result.transaction_id ?? "",
                } satisfies ClientResult);
            }

            if (!proceed) {
                return res.json({ next: "error", error: "authentication" } satisfies ClientResult);
            }

            return res.json(await finish(config, payable, payment.id, encrypted_card, result.card_brand, threeds, customer, req));
        } catch (err) {
            console.error("[checkout] pay failed:", err);
            return res.status(502).json({ next: "error", error: "generic" } satisfies ClientResult);
        }
    });

    /** Step 3 (challenge only): validate the Cardinal result JWT, then authorise. */
    router.post("/complete", api_limiter, async (req: Request<{ id: string }>, res: Response) => {
        try {
            const open = await open_payable(req, res);
            if (!open) return;
            const { payable, config } = open;

            const body = (req.body ?? {}) as Record<string, unknown>;
            const payment_id = str(body.payment_id, 64);
            const jwt = str(body.jwt, 20_000);
            const encrypted_card = str(body.encrypted_card, 20_000);

            const payment = is_id(payment_id, "payment")
                ? await db().payment.findUnique({ where: { id: payment_id } })
                : null;

            if (
                !payment ||
                payment.payable_kind !== source.kind ||
                payment.payable_id !== payable.id ||
                payment.status !== "CHALLENGE" ||
                !payment.threeds_authentication_id ||
                payment.card_fingerprint !== fingerprint(encrypted_card)
            ) {
                return res.status(400).json({ next: "error", error: "generic" } satisfies ClientResult);
            }

            const fail = async (error: string) => {
                await db().payment.update({ where: { id: payment.id }, data: { status: "AUTHENTICATION_FAILED", error } });
                return res.json({ next: "error", error: "authentication" } satisfies ClientResult);
            };

            // No JWT means the cardholder closed the challenge or Cardinal errored before producing a result.
            if (!jwt) {
                return fail("3DS challenge abandoned");
            }

            const validated = await validate_jwt(config, payment.threeds_authentication_id, jwt);
            if (validated.authentication_id !== payment.threeds_authentication_id || String(validated.error_no) !== "0") {
                return fail(`3DS validate: ${validated.error_no} ${validated.error_desc ?? ""}`.trim());
            }

            // Validate doesn't return the 3DS version / DS transaction id; those come from the lookup.
            const threeds = pick_threeds({
                ...(payment.threeds_result as ThreedsResult),
                ...validated.validation_result,
                error_no: String(validated.error_no),
                error_desc: validated.error_desc,
            });

            if (!threeds_ok(threeds)) {
                return fail(`3DS challenge result: ${threeds.pares_status ?? "-"}`);
            }

            await db().payment.update({ where: { id: payment.id }, data: { threeds_result: threeds as Prisma.InputJsonValue } });

            return res.json(
                await finish(
                    config,
                    payable,
                    payment.id,
                    encrypted_card,
                    payment.card_brand ?? undefined,
                    threeds,
                    payment.customer as Customer,
                    req,
                ),
            );
        } catch (err) {
            console.error("[checkout] complete failed:", err);
            return res.status(502).json({ next: "error", error: "generic" } satisfies ClientResult);
        }
    });

    return router;
};
