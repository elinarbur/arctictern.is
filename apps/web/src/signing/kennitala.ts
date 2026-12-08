/**
 * Kennitala (Icelandic ID number) in signing certificates, as ETSI EN 319 412-1 semantics identifiers:
 *
 *   person:       serialNumber           "PNOIS-<kt>"  (5.1.3, PNO: national personal number)
 *   organisation: organizationIdentifier "NTRIS-<kt>"  (5.1.4, NTR: national trade register)
 *
 * Both are kept as 10 digits, without the hyphen.
 */

export const OID_SERIAL_NUMBER = "2.5.4.5";
export const OID_ORGANIZATION_IDENTIFIER = "2.5.4.97";

export type KennitalaKind = "person" | "organisation";

/** "650626-0870" or "6506260870" → "6506260870"; anything else → null. */
export const clean_kennitala = (v: string) => {
    const digits = v.replace(/[\s-]/g, "");
    return /^\d{10}$/.test(digits) ? digits : null;
};

/**
 * Whether a kennitala is well formed: the 9th digit is the check digit (weights 3 2 7 6 5 4 3 2 over the first 8,
 * mod 11), and the 10th is the century (9 for 1900s, 0 for 2000s; 8 for the 1800s, still on some old records).
 * The first digit tells the kind: 0–3 is a person (day of birth), 4–7 an organisation (day + 40).
 */
export const check_kennitala = (kt: string): KennitalaKind | null => {
    if (!/^\d{10}$/.test(kt)) return null;
    const d = [...kt].map(Number);
    const sum = [3, 2, 7, 6, 5, 4, 3, 2].reduce((acc, w, i) => acc + w * d[i], 0);
    const check = (11 - (sum % 11)) % 11;
    if (check === 10 || check !== d[8]) return null;
    if (![9, 0, 8].includes(d[9])) return null;
    const day = d[0] * 10 + d[1];
    const month = d[2] * 10 + d[3];
    if (month < 1 || month > 12) return null;
    if (day >= 1 && day <= 31) return "person";
    if (day >= 41 && day <= 71) return "organisation";
    return null;
};

/** "6506260870" → "650626-0870". */
export const format_kennitala = (kt: string) => (/^\d{10}$/.test(kt) ? `${kt.slice(0, 6)}-${kt.slice(6)}` : kt);

/** The kennitala in a "PNOIS-…" or "NTRIS-…" value, or null if it isn't one. */
export const kennitala_from_identifier = (value: string | null | undefined, prefix: "PNOIS-" | "NTRIS-") =>
    value && value.startsWith(prefix) && /^\d{10}$/.test(value.slice(prefix.length))
        ? value.slice(prefix.length)
        : null;
