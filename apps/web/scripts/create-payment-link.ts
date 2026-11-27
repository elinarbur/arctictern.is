/**
 * Create a payment link from the command line (the staff portal does the same at /bakvinnsla/greidslur/hlekkir/nyr).
 *
 *   pnpm payment-link --title "Ráðgjöf, nóvember" --amount 129000
 *   pnpm payment-link --title "Hosting 2027" --amount 49,90 --currency EUR --reference INV-1042 --expires 2026-12-31
 *
 * --amount is in normal units (kr., EUR); it's stored in minor units.
 */
import { create_link, demo_mode, parse_amount } from "@/src/payments/store";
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

const fail = (msg: string): never => {
    console.error(msg);
    process.exit(1);
};

if (demo_mode()) fail("DATABASE_URL is not set");

const currency = values.currency!.toUpperCase() as Currency;
if (!(currency in CURRENCY_EXPONENT)) fail(`Unknown currency ${currency}`);
if (!values.title) fail("--title is required");

const amount = parse_amount(values.amount ?? "", currency) ?? fail(`--amount must be a positive amount in ${currency}`);

const expires_at = values.expires ? new Date(values.expires) : null;
if (expires_at && isNaN(+expires_at)) fail("--expires must be a date, e.g. 2026-12-31");

(async () => {
    const link = await create_link({
        title: values.title!,
        description: values.description,
        amount,
        currency,
        reference: values.reference,
        email: values.email,
        expires_at,
    });

    console.log(`${format_amount(link, "is")}  ${link.title}`);
    console.log(`https://arctictern.is/greida/${link.token}`);
    process.exit(0);
})().catch((err) => fail(String(err)));
