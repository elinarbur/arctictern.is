/**
 * Icelandic kennitala (national id for people and companies): ten digits, DDMMYY-SSCK where C is a mod-11
 * check digit over the first eight and K the century (9 = 1900s, 0 = 2000s). Companies add 40 to the day,
 * so their first digit is 4–7.
 */

const WEIGHTS = [3, 2, 7, 6, 5, 4, 3, 2];

/** The check digit for the first eight digits, or null when none is possible (those numbers are never issued). */
export const check_digit = (first8: string) => {
    const sum = WEIGHTS.reduce((s, w, i) => s + w * Number(first8[i]), 0);
    const c = (11 - (sum % 11)) % 11;
    return c === 10 ? null : c;
};

/** "520417-2570", "520417 2570" or "5204172570" -> "5204172570"; null if it isn't a valid kennitala. */
export const parse_kennitala = (input: string) => {
    const digits = input.replace(/[\s-]/g, "");
    if (!/^\d{10}$/.test(digits)) return null;
    if (check_digit(digits.slice(0, 8)) !== Number(digits[8])) return null;
    // Century digit: 8 (1800s) still appears on very old records; 9 and 0 are the normal ones.
    if (!"890".includes(digits[9])) return null;
    const day = Number(digits.slice(0, 2)) % 40;
    const month = Number(digits.slice(2, 4));
    if (day < 1 || day > 31 || month < 1 || month > 12) return null;
    return digits;
};

/** "5204172570" -> "520417-2570". */
export const format_kennitala = (kt: string | null | undefined) => (kt && kt.length === 10 ? `${kt.slice(0, 6)}-${kt.slice(6)}` : kt ?? "");

export const is_company = (kt: string) => Number(kt[0]) >= 4;
