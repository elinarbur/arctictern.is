/**
 * Create a payment link until there's an admin UI for it.
 *
 *   pnpm payment-link --title "Ráðgjöf, nóvember" --amount 129000
 *   pnpm payment-link --title "Hosting 2027" --amount 49.90 --currency EUR --reference INV-1042 --expires 2026-12-31
 *
 * --amount is in normal units (kr., EUR); it's stored in minor units.
 */
import { db } from "@/src/db";
import { new_link_id } from "@/src/payments/links";
import { CURRENCY_EXPONENT, format_amount, type Currency } from "@/src/payments/types";
import { parseArgs } from "util";

const { values } = parseArgs({
    options: {
        title: { type: "string" },
        amount: { type: "string" },
        currency: { type: "string", default: "ISK" },
        description: { type: "string" },
        reference: { type: "string" },
        email: { type: "string" },
        expires: { type: "string" },
    },
});

const fail = (msg: string) => {
    console.error(msg);
    process.exit(1);
};

const currency = values.currency!.toUpperCase() as Currency;
if (!(currency in CURRENCY_EXPONENT)) fail(`Unknown currency ${currency}`);
if (!values.title) fail("--title is required");

const exponent = CURRENCY_EXPONENT[currency];
const major = Number(values.amount);
const amount = Math.round(major * 10 ** exponent);
if (!Number.isFinite(major) || amount <= 0 || Math.abs(major * 10 ** exponent - amount) > 1e-6) {
    fail(`--amount must be a positive amount with at most ${exponent} decimals`);
}

const expires_at = values.expires ? new Date(values.expires) : null;
if (expires_at && isNaN(+expires_at)) fail("--expires must be a date, e.g. 2026-12-31");

(async () => {
    const link = await db().paymentLink.create({
        data: {
            id: new_link_id(),
            title: values.title!,
            description: values.description,
            amount,
            currency,
            reference: values.reference,
            email: values.email,
            expires_at,
        },
    });

    console.log(`${format_amount(link, "is")}  ${link.title}`);
    console.log(`https://arctictern.is/greida/${link.id}`);
    process.exit(0);
})().catch((err) => fail(String(err)));
