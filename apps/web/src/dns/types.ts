import { format_ip, parse_ip } from "@/src/dcim/ip";
import { parse_target } from "@/src/dns/names";

/**
 * The record types Knot DNS supports, and how each one's RDATA is entered.
 *
 * Common types have their own fields (validated, and rendered into zone file syntax here). The rest take RDATA as
 * it would appear in a zone file ("raw"). "Unknown" is RFC 3597: a type number and hex data, written as
 * `TYPE<n> \# <length> <hex>`. SOA isn't entered at all: it's built from the zone's own settings.
 */

export type Group = "common" | "security" | "dnssec" | "other" | "special";

type FieldKind = "ipv4" | "ipv6" | "name" | "u8" | "u16" | "text" | "hex" | "base64" | "choice";

export type Field = {
    key: string;
    kind: FieldKind;
    /** For "choice": [value, label]. Labels are technical names, the same in every language. */
    choices?: [string, string][];
    /** Takes the full width of the form row. */
    wide?: boolean;
    placeholder?: string;
    default?: string;
};

export type TypeDef = {
    type: string;
    group: Group;
    /** Structured fields; without them the type takes raw RDATA. */
    fields?: Field[];
    /** Turns validated field values into RDATA. Default: the values joined with spaces, in field order. */
    render?: (v: Record<string, string>) => string;
    /** Built by the app (SOA) or by Knot when signing (DNSSEC); shown, but not normally entered by hand. */
    generated?: "soa" | "dnssec";
};

/** A zone-file character-string: quoted, with \ and " escaped and anything outside printable ASCII as \DDD. */
const quote = (s: string) =>
    `"${[...Buffer.from(s, "utf8")]
        .map((b) => (b === 0x22 || b === 0x5c ? `\\${String.fromCharCode(b)}` : b < 0x20 || b > 0x7e ? `\\${String(b).padStart(3, "0")}` : String.fromCharCode(b)))
        .join("")}"`;

/** TXT data is a list of strings of at most 255 bytes each; long text (DKIM keys) is split, never mid-character. */
const txt = (s: string) => {
    const parts: string[] = [];
    let cur = "";
    for (const ch of s) {
        if (Buffer.byteLength(cur + ch, "utf8") > 255) {
            parts.push(cur);
            cur = "";
        }
        cur += ch;
    }
    parts.push(cur);
    return parts.map(quote).join(" ");
};

const name = (key: string, placeholder?: string): Field => ({ key, kind: "name", placeholder });
const u16 = (key: string, placeholder?: string): Field => ({ key, kind: "u16", placeholder });

const DNSSEC_ALGORITHMS: [string, string][] = [
    ["13", "13 · ECDSAP256SHA256"],
    ["15", "15 · ED25519"],
    ["8", "8 · RSASHA256"],
    ["14", "14 · ECDSAP384SHA384"],
    ["16", "16 · ED448"],
    ["10", "10 · RSASHA512"],
];
const DS = (type: string): TypeDef => ({
    type,
    group: "dnssec",
    fields: [
        u16("key_tag", "12345"),
        { key: "algorithm", kind: "choice", choices: DNSSEC_ALGORITHMS },
        { key: "digest_type", kind: "choice", choices: [["2", "2 · SHA-256"], ["4", "4 · SHA-384"], ["1", "1 · SHA-1"]] },
        { key: "digest", kind: "hex", wide: true },
    ],
});
const TLSA = (type: string): TypeDef => ({
    type,
    group: "security",
    fields: [
        { key: "usage", kind: "choice", choices: [["3", "3 · DANE-EE"], ["2", "2 · DANE-TA"], ["1", "1 · PKIX-EE"], ["0", "0 · PKIX-TA"]] },
        { key: "selector", kind: "choice", choices: [["1", "1 · SPKI"], ["0", "0 · Cert"]] },
        { key: "matching", kind: "choice", choices: [["1", "1 · SHA-256"], ["2", "2 · SHA-512"], ["0", "0 · Full"]] },
        { key: "data", kind: "hex", wide: true },
    ],
});
const raw = (type: string, group: Group, generated?: TypeDef["generated"]): TypeDef => ({ type, group, generated });

export const TYPES: TypeDef[] = [
    // Common
    { type: "A", group: "common", fields: [{ key: "address", kind: "ipv4", placeholder: "198.51.100.10" }] },
    { type: "AAAA", group: "common", fields: [{ key: "address", kind: "ipv6", placeholder: "2001:db8::10" }] },
    { type: "CNAME", group: "common", fields: [name("target", "web-01.arctictern.is")] },
    { type: "MX", group: "common", fields: [u16("preference", "10"), name("exchange", "mail.arctictern.is")] },
    { type: "TXT", group: "common", fields: [{ key: "text", kind: "text", wide: true, placeholder: "v=spf1 mx -all" }], render: (v) => txt(v.text) },
    { type: "NS", group: "common", fields: [name("target", "ns1.arctictern.is")] },
    { type: "SRV", group: "common", fields: [u16("priority", "10"), u16("weight", "5"), u16("port", "443"), name("target", "web-01.arctictern.is")] },
    {
        type: "CAA",
        group: "common",
        fields: [
            { key: "flags", kind: "choice", choices: [["0", "0"], ["128", "128 · critical"]] },
            {
                key: "tag",
                kind: "choice",
                choices: ["issue", "issuewild", "iodef", "issuemail", "issuevmc", "contactemail", "contactphone"].map((t) => [t, t]),
            },
            { key: "value", kind: "text", placeholder: "letsencrypt.org" },
        ],
        render: (v) => `${v.flags} ${v.tag} ${quote(v.value)}`,
    },
    { type: "PTR", group: "common", fields: [name("target", "web-01.arctictern.is")] },
    // Keys and certificates
    {
        type: "SSHFP",
        group: "security",
        fields: [
            { key: "algorithm", kind: "choice", choices: [["4", "4 · Ed25519"], ["3", "3 · ECDSA"], ["1", "1 · RSA"], ["6", "6 · Ed448"], ["2", "2 · DSA"]] },
            { key: "fp_type", kind: "choice", choices: [["2", "2 · SHA-256"], ["1", "1 · SHA-1"]] },
            { key: "fingerprint", kind: "hex", wide: true },
        ],
    },
    TLSA("TLSA"),
    TLSA("SMIMEA"),
    { type: "OPENPGPKEY", group: "security", fields: [{ key: "key", kind: "base64", wide: true }] },
    raw("CERT", "security"),
    raw("IPSECKEY", "security"),
    raw("KEY", "security"),
    // DNSSEC
    DS("DS"),
    DS("CDS"),
    raw("CDNSKEY", "dnssec"),
    raw("DNSKEY", "dnssec", "dnssec"),
    raw("RRSIG", "dnssec", "dnssec"),
    raw("NSEC", "dnssec", "dnssec"),
    raw("NSEC3", "dnssec", "dnssec"),
    raw("NSEC3PARAM", "dnssec", "dnssec"),
    raw("ZONEMD", "dnssec", "dnssec"),
    raw("CSYNC", "dnssec"),
    // Everything else
    { type: "DNAME", group: "other", fields: [name("target", "example.net")] },
    { type: "URI", group: "other", fields: [u16("priority", "10"), u16("weight", "1"), { key: "target", kind: "text", placeholder: "https://arctictern.is/" }], render: (v) => `${v.priority} ${v.weight} ${quote(v.target)}` },
    raw("NAPTR", "other"),
    { type: "HINFO", group: "other", fields: [{ key: "cpu", kind: "text", placeholder: "RFC8482" }, { key: "os", kind: "text" }], render: (v) => `${quote(v.cpu)} ${quote(v.os)}` },
    { type: "SPF", group: "other", fields: [{ key: "text", kind: "text", wide: true, placeholder: "v=spf1 mx -all" }], render: (v) => txt(v.text) },
    ...["RP", "LOC", "DHCID", "APL", "AFSDB", "RT", "KX", "MINFO", "NID", "L32", "L64", "LP", "EUI48", "EUI64"].map((t) => raw(t, "other")),
    // Special
    raw("SOA", "special", "soa"),
    { type: "Unknown", group: "special", fields: [{ key: "type_number", kind: "u16", placeholder: "65534" }, { key: "data", kind: "hex", wide: true }] },
];

export const TYPE_BY_NAME = new Map(TYPES.map((t) => [t.type, t]));
export const GROUPS: Group[] = ["common", "security", "dnssec", "other", "special"];

/** Types that may not share an owner name with a CNAME (everything except DNSSEC bookkeeping). */
export const CNAME_COMPANIONS = new Set(["RRSIG", "NSEC", "NSEC3"]);

export type BuildResult = { ok: true; data: string; type: string; fields: Record<string, string> } | { ok: false; errors: Record<string, string> };

/**
 * Validates the form values for `type` and builds its RDATA. Errors are codes per field key:
 * "required", "invalid" or "range".
 */
export const build_rdata = (type: string, input: Record<string, string>): BuildResult => {
    const def = TYPE_BY_NAME.get(type);
    if (!def || def.generated === "soa") return { ok: false, errors: { type: "invalid" } };

    if (!def.fields) {
        const rdata = (input.rdata ?? "").trim().replace(/\s+/g, " ");
        if (!rdata) return { ok: false, errors: { rdata: "required" } };
        if (/[\r\n]/.test(input.rdata ?? "") || rdata.length > 8000) return { ok: false, errors: { rdata: "invalid" } };
        return { ok: true, type, data: rdata, fields: { rdata } };
    }

    const errors: Record<string, string> = {};
    const v: Record<string, string> = {};
    for (const f of def.fields) {
        const s = (input[f.key] ?? "").trim();
        if (!s && f.kind !== "text") {
            errors[f.key] = "required";
            continue;
        }
        switch (f.kind) {
            case "ipv4":
            case "ipv6": {
                const ip = parse_ip(s);
                if (!ip || ip.family !== (f.kind === "ipv4" ? 4 : 6)) errors[f.key] = "invalid";
                else v[f.key] = format_ip(ip);
                break;
            }
            case "name": {
                const n = parse_target(s);
                if (!n) errors[f.key] = "invalid";
                else v[f.key] = n;
                break;
            }
            case "u8":
            case "u16": {
                const max = f.kind === "u8" ? 255 : 65535;
                if (!/^\d{1,5}$/.test(s) || Number(s) > max) errors[f.key] = "range";
                else v[f.key] = String(Number(s));
                break;
            }
            case "hex": {
                const h = s.replace(/[\s:]/g, "").toLowerCase();
                if (!/^([0-9a-f]{2})+$/.test(h)) errors[f.key] = "invalid";
                else v[f.key] = h;
                break;
            }
            case "base64": {
                const b = s.replace(/\s/g, "");
                if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b)) errors[f.key] = "invalid";
                else v[f.key] = b;
                break;
            }
            case "choice":
                if (!f.choices!.some(([value]) => value === s)) errors[f.key] = "invalid";
                else v[f.key] = s;
                break;
            case "text":
                if (!s && f.key !== "os") errors[f.key] = "required";
                else if (/[\r\n]/.test(s) || s.length > 4000) errors[f.key] = "invalid";
                else v[f.key] = s;
                break;
        }
    }
    if (Object.keys(errors).length) return { ok: false, errors };

    if (type === "Unknown") {
        const n = Number(v.type_number);
        if (n < 1) return { ok: false, errors: { type_number: "range" } };
        return { ok: true, type: `TYPE${n}`, data: `\\# ${v.data.length / 2} ${v.data}`, fields: v };
    }
    const data = def.render ? def.render(v) : def.fields.map((f) => v[f.key]).join(" ");
    return { ok: true, type, data, fields: v };
};

/** The catalog entry a stored record's type belongs to ("TYPE65534" -> Unknown). */
export const type_def = (type: string) => TYPE_BY_NAME.get(type) ?? (/^TYPE\d+$/.test(type) ? TYPE_BY_NAME.get("Unknown")! : undefined);
