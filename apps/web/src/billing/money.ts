import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";

/**
 * Invoice arithmetic. Amounts are integers in the currency's minor units (ISK has none). Each line is rounded on
 * its own: net = quantity × unit price − discount, VAT = net × rate; the invoice totals are the sums of the lines.
 */

/** VAT rates in Iceland: general, reduced (food, books, accommodation, ...) and exempt. */
export const VAT_RATES = [24, 11, 0] as const;

export type LineAmounts = { quantity: number; unit_price: number; vat_percent: number; discount_percent: number };

/** Rounds half away from zero, after clearing float noise (0.1 × 3 = 0.30000000000000004). */
const round = (x: number) => {
    const clean = Number(x.toFixed(6));
    return Math.sign(clean) * Math.round(Math.abs(clean));
};

export const line_amounts = (l: LineAmounts) => {
    const excl = round(l.quantity * l.unit_price * (1 - l.discount_percent / 100));
    const vat = round((excl * l.vat_percent) / 100);
    return { amount_excl_vat: excl, amount_vat: vat };
};

export const invoice_totals = (lines: LineAmounts[]) => {
    let excl = 0;
    let vat = 0;
    for (const l of lines) {
        const a = line_amounts(l);
        excl += a.amount_excl_vat;
        vat += a.amount_vat;
    }
    return { amount_excl_vat: excl, amount_vat: vat, amount_incl_vat: excl + vat };
};

/** VAT per rate, for the summary under the lines: [{ rate: 24, base: 100000, vat: 24000 }, ...]. */
export const vat_breakdown = (lines: (LineAmounts & { amount_excl_vat: number; amount_vat: number })[]) => {
    const by = new Map<number, { rate: number; base: number; vat: number }>();
    for (const l of lines) {
        const row = by.get(l.vat_percent) ?? { rate: l.vat_percent, base: 0, vat: 0 };
        row.base += l.amount_excl_vat;
        row.vat += l.amount_vat;
        by.set(l.vat_percent, row);
    }
    return [...by.values()].sort((a, b) => b.rate - a.rate);
};

/**
 * A price typed by a person, in major units: "12.900" / "12900" ISK -> 12900, "49,90" / "49.90" EUR -> 4990,
 * "-5000" -> -5000 (a discount line). null if it isn't a valid amount for the currency.
 */
export const parse_price = (input: string, currency: Currency) => {
    const exponent = CURRENCY_EXPONENT[currency];
    let s = input.trim().replace(/[\s ]/g, "");
    const negative = s.startsWith("-");
    if (negative) s = s.slice(1);
    // Dots followed by exactly three digits are thousands separators (Icelandic style); a comma is the decimal mark.
    s = s.replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", ".");
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    const [whole, fraction = ""] = s.split(".");
    if (fraction.length > exponent) return null;
    const amount = Number(whole) * 10 ** exponent + Number(fraction.padEnd(exponent, "0") || 0);
    if (!Number.isSafeInteger(amount)) return null;
    return negative ? -amount : amount;
};

/** "1,5" / "1.5" / "10" -> number with at most three decimals; null otherwise. */
export const parse_quantity = (input: string) => {
    const s = input.trim().replace(/\s/g, "").replace(",", ".");
    if (!/^-?\d{1,9}(\.\d{1,3})?$/.test(s)) return null;
    const n = Number(s);
    return n === 0 ? null : n;
};

/** "24", "24,0", "11.5" -> 0..100 with at most two decimals; null otherwise. */
export const parse_percent = (input: string) => {
    const s = input.trim().replace("%", "").replace(",", ".");
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
    const n = Number(s);
    return n <= 100 ? n : null;
};

/** Minor units -> the string a person would type back in, e.g. 4990 EUR -> "49,90", 12900 ISK -> "12900". */
export const price_input = (amount: number, currency: Currency) => {
    const exponent = CURRENCY_EXPONENT[currency];
    if (!exponent) return String(amount);
    const sign = amount < 0 ? "-" : "";
    const abs = Math.abs(amount);
    return `${sign}${Math.floor(abs / 10 ** exponent)},${String(abs % 10 ** exponent).padStart(exponent, "0")}`;
};

/** Minor units -> major units as a number, for APIs that want decimals (Payday). */
export const to_major = (amount: number, currency: Currency) => amount / 10 ** CURRENCY_EXPONENT[currency];
