import type { Dictionary } from "@/src/i18n/is";

/**
 * Anything the checkout page can take payment for. Pay-by-link is the first source; "pay invoice by
 * reference" will be another one that resolves an invoice into this same shape.
 */
export type Payable = {
    kind: "link" | "invoice";
    /** Id within its kind (link id, invoice reference). Only used in URLs and logs. */
    id: string;
    /** Sent to Verifone as merchant_reference; shows up in Verifone Central and on settlement reports. */
    merchant_reference: string;
    title: string;
    description?: string;
    /** Amount in the currency's minor units (see CURRENCY_EXPONENT). */
    amount: number;
    currency: Currency;
    /** Rows shown under the amount, e.g. reference / invoice number / due date. */
    details?: { key: keyof Dictionary["payment"]["fields"]; value: string }[];
    status: "open" | "paid" | "expired";
    paid_at?: Date;
    /** Prefill for the email field, if we already know who's paying. */
    email?: string;
};

export type Currency = "ISK" | "EUR" | "USD" | "GBP" | "DKK" | "NOK" | "SEK";

/**
 * Number of decimals in each currency's minor unit, as card networks use them.
 * ISK is 0 in practice (ISO 4217 says 0 too since 2024), so 12.900 kr. is amount 12900.
 */
export const CURRENCY_EXPONENT: Record<Currency, number> = {
    ISK: 0,
    EUR: 2,
    USD: 2,
    GBP: 2,
    DKK: 2,
    NOK: 2,
    SEK: 2,
};

export const format_amount = (payable: Pick<Payable, "amount" | "currency">, lang: string) => {
    const exponent = CURRENCY_EXPONENT[payable.currency];

    return new Intl.NumberFormat(lang === "is" ? "is-IS" : "en-GB", {
        style: "currency",
        currency: payable.currency,
        minimumFractionDigits: exponent,
        maximumFractionDigits: exponent,
    }).format(payable.amount / 10 ** exponent);
};
