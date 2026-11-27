/**
 * Domain names as people type them, turned into what goes in a zone file.
 *
 * Zones are stored without the trailing dot ("arctictern.is"). Owner names are relative to the zone ("@", "www",
 * "*.dev"). Names in RDATA (MX exchange, CNAME target, ...) follow one friendly rule instead of the zone-file rule
 * that trips everyone up:
 *
 *   "@"                  the zone apex                   -> "@"
 *   "mail"               no dot: a name in this zone      -> "mail"            (relative, as typed)
 *   "mail.example.com"   has a dot: a full name           -> "mail.example.com." (the dot is added)
 *   "mail.example.com."  already absolute                 -> as typed
 */

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

/** True if every label is valid (letters, digits, - and _; 1–63 characters; no leading/trailing hyphen). */
const labels_ok = (labels: string[], allow_wildcard = false) =>
    labels.length > 0 && labels.every((l, i) => LABEL.test(l) || (allow_wildcard && i === 0 && l === "*"));

/** A zone name: "arctictern.is", "1.20.10.in-addr.arpa". Lower case, no trailing dot; null if invalid. */
export const parse_zone_name = (input: string) => {
    const s = input.trim().toLowerCase().replace(/\.$/, "");
    if (!s || s.length > 253) return null;
    const labels = s.split(".");
    return labels.length >= 2 && labels_ok(labels) ? s : null;
};

/**
 * An owner name relative to `zone`. Accepts "@", "", "www", "*.dev", or a full name inside the zone
 * ("www.arctictern.is" / "www.arctictern.is."). Null if invalid or outside the zone.
 */
export const parse_owner = (input: string, zone: string) => {
    let s = input.trim().toLowerCase();
    if (s === "" || s === "@" || s === `${zone}.` || s === zone) return "@";
    if (s.endsWith(`.${zone}.`)) s = s.slice(0, -(zone.length + 2));
    else if (s.endsWith(`.${zone}`)) s = s.slice(0, -(zone.length + 1));
    else if (s.endsWith(".")) return null; // absolute, but not in this zone
    return labels_ok(s.split("."), true) && `${s}.${zone}`.length <= 253 ? s : null;
};

/** A domain name inside RDATA (see the rule at the top). Null if invalid. */
export const parse_target = (input: string) => {
    const s = input.trim().toLowerCase();
    if (s === "@") return "@";
    if (s === ".") return "."; // the root, e.g. a "null MX" (RFC 7505)
    const bare = s.replace(/\.$/, "");
    if (!bare || bare.length > 253 || !labels_ok(bare.split("."))) return null;
    return bare.includes(".") ? `${bare}.` : bare;
};

/** An absolute name for the SOA (always ends with a dot). */
export const parse_fqdn = (input: string) => {
    const s = input.trim().toLowerCase().replace(/\.$/, "");
    return s.includes(".") && labels_ok(s.split(".")) ? `${s}.` : null;
};

/** hostmaster@arctictern.is -> "hostmaster.arctictern.is." (dots in the local part escaped, as RFC 1035 says). */
export const email_to_rname = (email: string) => {
    const at = email.lastIndexOf("@");
    return `${email.slice(0, at).replace(/\./g, "\\.")}.${email.slice(at + 1).replace(/\.$/, "")}.`;
};

/** "www" in zone "arctictern.is" -> "www.arctictern.is" (for display). */
export const fqdn = (owner: string, zone: string) => (owner === "@" ? zone : `${owner}.${zone}`);
