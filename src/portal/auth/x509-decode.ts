import { createHash, createPublicKey, X509Certificate } from "crypto";

/**
 * A small X.509 decoder for showing certificates to people: every field of the TBS certificate and the
 * common extensions decoded, roughly what the Windows certificate dialog shows. Node's X509Certificate only
 * offers a summary, and node-forge can't read EC keys. Unknown extensions fall back to hex.
 *
 * For display only. Nothing here decides whether a certificate is trusted; that is mtls.ts's job.
 */

// ---- DER ---------------------------------------------------------------------------------------

type Tlv = {
    cls: number; // 0 universal, 1 application, 2 context, 3 private
    constructed: boolean;
    tag: number;
    content: Buffer;
    /** The whole element: header + content. */
    raw: Buffer;
    children: Tlv[];
};

const read_tlv = (buf: Buffer, offset: number): { node: Tlv; next: number } => {
    const first = buf[offset];
    let pos = offset + 1;
    let tag = first & 0x1f;
    if (tag === 0x1f) {
        tag = 0;
        let b: number;
        do {
            b = buf[pos++];
            tag = (tag << 7) | (b & 0x7f);
        } while (b & 0x80);
    }

    let len = buf[pos++];
    if (len & 0x80) {
        const n = len & 0x7f;
        if (n === 0 || n > 4) throw new Error("unsupported DER length");
        len = 0;
        for (let i = 0; i < n; i++) len = len * 256 + buf[pos++];
    }
    if (pos + len > buf.length) throw new Error("truncated DER");

    const content = buf.subarray(pos, pos + len);
    const constructed = (first & 0x20) !== 0;
    return {
        node: {
            cls: first >> 6,
            constructed,
            tag,
            content,
            raw: buf.subarray(offset, pos + len),
            children: constructed ? read_all(content) : [],
        },
        next: pos + len,
    };
};

const read_all = (buf: Buffer) => {
    const out: Tlv[] = [];
    for (let pos = 0; pos < buf.length; ) {
        const { node, next } = read_tlv(buf, pos);
        out.push(node);
        pos = next;
    }
    return out;
};

const der = (buf: Buffer) => read_tlv(buf, 0).node;

const U = { BOOLEAN: 1, INTEGER: 2, BIT_STRING: 3, OCTET_STRING: 4, NULL: 5, OID: 6, SEQUENCE: 16 } as const;
const is_ctx = (n: Tlv | undefined, tag: number): boolean => !!n && n.cls === 2 && n.tag === tag;

const oid_of = (content: Buffer) => {
    const parts: number[] = [];
    let v = 0;
    for (const b of content) {
        v = v * 128 + (b & 0x7f);
        if (!(b & 0x80)) {
            if (!parts.length) parts.push(v < 80 ? Math.floor(v / 40) : 2, v < 80 ? v % 40 : v - 80);
            else parts.push(v);
            v = 0;
        }
    }
    return parts.join(".");
};

const string_of = (n: Tlv) => {
    switch (n.tag) {
        case 30: // BMPString
            return Buffer.from(n.content).swap16().toString("utf16le");
        case 28: // UniversalString
            return Array.from({ length: n.content.length / 4 }, (_, i) => String.fromCodePoint(n.content.readUInt32BE(i * 4))).join("");
        case 20: // TeletexString: close enough
            return n.content.toString("latin1");
        default:
            // UTF8String/PrintableString/IA5String... Some issuers put Latin-1 bytes in a UTF8String; show those
            // as Latin-1 rather than as replacement characters.
            try {
                return new TextDecoder("utf-8", { fatal: true }).decode(n.content);
            } catch {
                return n.content.toString("latin1");
            }
    }
};

const hex = (buf: Buffer, sep = " ") => [...buf].map((b) => b.toString(16).padStart(2, "0")).join(sep);

const time_of = (n: Tlv) => {
    const s = n.content.toString("ascii");
    // UTCTime YYMMDDHHMMSSZ (years 50-99 are 19xx) / GeneralizedTime YYYYMMDDHHMMSSZ
    const full = n.tag === 23 ? (Number(s.slice(0, 2)) >= 50 ? "19" : "20") + s : s;
    return new Date(`${full.slice(0, 4)}-${full.slice(4, 6)}-${full.slice(6, 8)}T${full.slice(8, 10)}:${full.slice(10, 12)}:${full.slice(12, 14)}Z`);
};

/** Bits set in a BIT STRING, most significant first (bit 0 = first bit, as ASN.1 numbers them). */
const bits_of = (n: Tlv) => {
    const unused = n.content[0];
    const bytes = n.content.subarray(1);
    const out: number[] = [];
    bytes.forEach((byte, i) => {
        for (let b = 0; b < 8; b++) {
            if (i === bytes.length - 1 && b >= 8 - unused) break;
            if (byte & (0x80 >> b)) out.push(i * 8 + b);
        }
    });
    return out;
};

// ---- Names for OIDs --------------------------------------------------------------------------------

const OIDS: Record<string, string> = {
    // Name attributes
    "2.5.4.3": "CN",
    "2.5.4.4": "SN",
    "2.5.4.5": "SERIALNUMBER",
    "2.5.4.6": "C",
    "2.5.4.7": "L",
    "2.5.4.8": "S",
    "2.5.4.9": "STREET",
    "2.5.4.10": "O",
    "2.5.4.11": "OU",
    "2.5.4.12": "T",
    "2.5.4.42": "G",
    "2.5.4.97": "organizationIdentifier",
    "1.2.840.113549.1.9.1": "E",
    "0.9.2342.19200300.100.1.25": "DC",
    "0.9.2342.19200300.100.1.1": "UID",
    // Signature algorithms
    "1.2.840.113549.1.1.5": "sha1RSA",
    "1.2.840.113549.1.1.11": "sha256RSA",
    "1.2.840.113549.1.1.12": "sha384RSA",
    "1.2.840.113549.1.1.13": "sha512RSA",
    "1.2.840.113549.1.1.10": "RSASSA-PSS",
    "1.2.840.10045.4.3.2": "sha256ECDSA",
    "1.2.840.10045.4.3.3": "sha384ECDSA",
    "1.2.840.10045.4.3.4": "sha512ECDSA",
    "1.3.101.112": "Ed25519",
    "1.3.101.113": "Ed448",
    // Public key algorithms and curves
    "1.2.840.113549.1.1.1": "RSA",
    "1.2.840.10045.2.1": "ECC",
    "1.2.840.10045.3.1.7": "ECDSA_P256 (prime256v1)",
    "1.3.132.0.34": "ECDSA_P384 (secp384r1)",
    "1.3.132.0.35": "ECDSA_P521 (secp521r1)",
    // Extensions
    "2.5.29.14": "Subject Key Identifier",
    "2.5.29.15": "Key Usage",
    "2.5.29.17": "Subject Alternative Name",
    "2.5.29.18": "Issuer Alternative Name",
    "2.5.29.19": "Basic Constraints",
    "2.5.29.30": "Name Constraints",
    "2.5.29.31": "CRL Distribution Points",
    "2.5.29.32": "Certificate Policies",
    "2.5.29.35": "Authority Key Identifier",
    "2.5.29.36": "Policy Constraints",
    "2.5.29.37": "Enhanced Key Usage",
    "2.5.29.54": "Inhibit Any Policy",
    "1.3.6.1.5.5.7.1.1": "Authority Information Access",
    "1.3.6.1.4.1.11129.2.4.2": "SCT List",
    "1.3.6.1.4.1.311.20.2": "Certificate Template Name",
    "1.3.6.1.4.1.311.21.7": "Certificate Template Information",
    "1.3.6.1.4.1.311.21.10": "Application Policies",
    "2.16.840.1.113730.1.13": "Netscape Comment",
    // Extended key usages
    "1.3.6.1.5.5.7.3.1": "Server Authentication",
    "1.3.6.1.5.5.7.3.2": "Client Authentication",
    "1.3.6.1.5.5.7.3.3": "Code Signing",
    "1.3.6.1.5.5.7.3.4": "Secure Email",
    "1.3.6.1.5.5.7.3.8": "Time Stamping",
    "1.3.6.1.5.5.7.3.9": "OCSP Signing",
    "1.3.6.1.4.1.311.20.2.2": "Smart Card Logon",
    "1.3.6.1.4.1.311.10.3.12": "Document Signing",
    "2.5.29.37.0": "Any Purpose",
    // Access methods, policies, other names
    "1.3.6.1.5.5.7.48.1": "On-line Certificate Status Protocol",
    "1.3.6.1.5.5.7.48.2": "Certification Authority Issuer",
    "1.3.6.1.5.5.7.2.1": "CPS",
    "1.3.6.1.5.5.7.2.2": "User Notice",
    "2.5.29.32.0": "All Issuance Policies",
    "2.23.140.1.1": "Extended Validation",
    "2.23.140.1.2.1": "Domain Validated",
    "2.23.140.1.2.2": "Organization Validated",
    "2.23.140.1.2.3": "Individual Validated",
    "1.3.6.1.4.1.311.20.2.3": "Principal Name",
};

const ATTRIBUTE_LABELS: Record<string, string> = {
    CN: "Common name",
    SN: "Surname",
    G: "Given name",
    SERIALNUMBER: "Serial number",
    C: "Country",
    L: "Locality",
    S: "State or province",
    STREET: "Street",
    O: "Organization",
    OU: "Organizational unit",
    T: "Title",
    E: "Email",
    DC: "Domain component",
    UID: "User ID",
};

export const oid_name = (oid: string) => OIDS[oid] ?? oid;

// ---- Structures --------------------------------------------------------------------------------

export type Attribute = { oid: string; short: string; label: string; value: string };

/** Name ::= SEQUENCE OF RelativeDistinguishedName (SET OF AttributeTypeAndValue) */
const name_of = (n: Tlv): Attribute[] =>
    n.children.flatMap((set) =>
        set.children.map((atv) => {
            const oid = oid_of(atv.children[0].content);
            const short = OIDS[oid] ?? oid;
            return { oid, short, label: ATTRIBUTE_LABELS[short] ?? short, value: string_of(atv.children[1]) };
        }),
    );

/** Most specific first, like Windows: "CN=..., OU=..., O=..., C=..." */
const dn_of = (attrs: Attribute[]) => [...attrs].reverse().map((a) => `${a.short}=${a.value}`).join(", ");

const ip_of = (b: Buffer) =>
    b.length === 4
        ? [...b].join(".")
        : b.length === 16
          ? Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(":").replace(/(^|:)0(:0)+(:|$)/, "::")
          : hex(b);

/** GeneralName, as "Type=value" the way Windows lists them. */
const general_name = (n: Tlv): string => {
    switch (n.tag) {
        case 0: {
            const oid = oid_of(n.children[0].content);
            const inner = n.children[1]?.children[0];
            return `Other Name: ${oid_name(oid)}=${inner ? string_of(inner) : ""}`;
        }
        case 1:
            return `RFC822 Name=${n.content.toString("ascii")}`;
        case 2:
            return `DNS Name=${n.content.toString("ascii")}`;
        case 4:
            return `Directory Address: ${dn_of(name_of(n.children[0]))}`;
        case 6:
            return `URL=${n.content.toString("ascii")}`;
        case 7:
            return `IP Address=${ip_of(n.content)}`;
        case 8:
            return `Registered ID=${oid_of(n.content)}`;
        default:
            return `[${n.tag}] ${hex(n.content)}`;
    }
};

const KEY_USAGE = [
    "Digital Signature",
    "Non-Repudiation",
    "Key Encipherment",
    "Data Encipherment",
    "Key Agreement",
    "Certificate Signing",
    "CRL Signing",
    "Encipher Only",
    "Decipher Only",
];

/** Decoded extension values, one string per line. Throws on malformed input (the caller falls back to hex). */
const EXTENSIONS: Record<string, (v: Tlv) => string[]> = {
    "2.5.29.14": (v) => [hex(v.content, "")],
    // Shown like Windows: "Digital Signature, Key Encipherment (a0)"
    "2.5.29.15": (v) => [`${bits_of(v).map((b) => KEY_USAGE[b] ?? `bit ${b}`).join(", ")} (${hex(v.content.subarray(1), "")})`],
    "2.5.29.17": (v) => v.children.map(general_name),
    "2.5.29.18": (v) => v.children.map(general_name),
    "2.5.29.19": (v) => {
        const ca = v.children.find((c) => c.tag === U.BOOLEAN)?.content[0] ? true : false;
        const len = v.children.find((c) => c.tag === U.INTEGER);
        return [
            `Subject Type=${ca ? "CA" : "End Entity"}`,
            `Path Length Constraint=${len ? parseInt(hex(len.content, ""), 16) : "None"}`,
        ];
    },
    "2.5.29.37": (v) => v.children.map((c) => `${oid_name(oid_of(c.content))} (${oid_of(c.content)})`),
    "2.5.29.35": (v) =>
        v.children.flatMap((c) =>
            is_ctx(c, 0)
                ? [`KeyID=${hex(c.content, "")}`]
                : is_ctx(c, 1)
                  ? c.children.map((g) => `Certificate Issuer: ${general_name(g)}`)
                  : is_ctx(c, 2)
                    ? [`Certificate SerialNumber=${hex(c.content, "")}`]
                    : [],
        ),
    "2.5.29.31": (v) =>
        v.children.flatMap((dp, i) => [
            `[${i + 1}]CRL Distribution Point`,
            ...dp.children
                .filter((c) => is_ctx(c, 0))
                .flatMap((name) => name.children.filter((c) => is_ctx(c, 0)).flatMap((full) => full.children.map((g) => `     ${general_name(g)}`))),
        ]),
    "1.3.6.1.5.5.7.1.1": (v) =>
        v.children.flatMap((ad, i) => [
            `[${i + 1}]Authority Info Access`,
            `     Access Method=${oid_name(oid_of(ad.children[0].content))} (${oid_of(ad.children[0].content)})`,
            `     Alternative Name: ${general_name(ad.children[1])}`,
        ]),
    "2.5.29.32": (v) =>
        v.children.flatMap((pi, i) => {
            const oid = oid_of(pi.children[0].content);
            const qualifiers = pi.children[1]?.children ?? [];
            return [
                `[${i + 1}]Certificate Policy:`,
                `     Policy Identifier=${OIDS[oid] ? `${OIDS[oid]} (${oid})` : oid}`,
                ...qualifiers.flatMap((q) => {
                    const qoid = oid_of(q.children[0].content);
                    const val = q.children[1];
                    if (qoid === "1.3.6.1.5.5.7.2.1") return [`     Qualifier: CPS=${string_of(val)}`];
                    const text = val?.children.find((c) => c.cls === 0 && c.tag !== U.SEQUENCE);
                    return [`     Qualifier: User Notice${text ? `=${string_of(text)}` : ""}`];
                }),
            ];
        }),
    "2.5.29.30": (v) =>
        v.children.flatMap((c) => [
            is_ctx(c, 0) ? "Permitted" : "Excluded",
            ...c.children.map((subtree) => `     ${general_name(subtree.children[0])}`),
        ]),
    // An OCTET STRING holding a TLS-encoded list: u16 total length, then u16-length-prefixed SCTs.
    "1.3.6.1.4.1.11129.2.4.2": (v) => {
        let count = 0;
        for (let pos = 2; pos + 2 <= v.content.length; pos += 2 + v.content.readUInt16BE(pos)) count++;
        return [`${count} signed certificate timestamp${count === 1 ? "" : "s"}`];
    },
    "2.16.840.1.113730.1.13": (v) => [string_of(v)],
};

// ---- The certificate ---------------------------------------------------------------------------

export type DecodedExtension = { oid: string; name: string; critical: boolean; lines: string[]; hex: string };

export type DecodedCertificate = {
    pem: string;
    version: number;
    serial: string;
    signature_algorithm: string;
    signature_hash: string | null;
    issuer: Attribute[];
    issuer_dn: string;
    subject: Attribute[];
    subject_dn: string;
    common_name: string;
    not_before: Date;
    not_after: Date;
    public_key: { algorithm: string; size: string; parameters: string; value: string };
    extensions: DecodedExtension[];
    purposes: string[];
    is_ca: boolean;
    self_signed: boolean;
    thumbprint_sha1: string;
    thumbprint_sha256: string;
    signature_value: string;
};

const SIGNATURE_HASH: Record<string, string> = {
    sha1RSA: "sha1",
    sha256RSA: "sha256",
    sha384RSA: "sha384",
    sha512RSA: "sha512",
    sha256ECDSA: "sha256",
    sha384ECDSA: "sha384",
    sha512ECDSA: "sha512",
};

const public_key_of = (spki: Tlv, raw: Buffer) => {
    const alg_oid = oid_of(spki.children[0].children[0].content);
    const param = spki.children[0].children[1];
    const key_bits = spki.children[1].content.subarray(1); // drop the "unused bits" byte

    let size = "";
    try {
        const details = createPublicKey({ key: raw, format: "der", type: "spki" }).asymmetricKeyDetails;
        size = details?.modulusLength
            ? `${details.modulusLength} Bits`
            : details?.namedCurve
              ? { prime256v1: "256 Bits", secp384r1: "384 Bits", secp521r1: "521 Bits" }[details.namedCurve] ?? details.namedCurve
              : alg_oid === "1.3.101.112"
                ? "256 Bits"
                : "";
    } catch {
        // unusual key type: leave the size empty
    }

    const parameters = !param ? "" : param.tag === U.OID ? `${oid_name(oid_of(param.content))}` : param.tag === U.NULL ? "05 00" : hex(param.content);
    return { algorithm: oid_name(alg_oid), size, parameters, value: hex(key_bits) };
};

export const decode_certificate = (raw: Buffer): DecodedCertificate => {
    const cert = der(raw);
    const [tbs, sig_alg, sig] = cert.children;
    let i = 0;
    const version = is_ctx(tbs.children[0], 0) ? tbs.children[i++].children[0].content[0] + 1 : 1;
    const serial = tbs.children[i++].content;
    i++; // inner signature algorithm (same as the outer one)
    const issuer = name_of(tbs.children[i++]);
    const validity = tbs.children[i++];
    const subject = name_of(tbs.children[i++]);
    const spki_node = tbs.children[i++];

    const ext_container = tbs.children.slice(i).find((c) => is_ctx(c, 3));
    const extensions: DecodedExtension[] = (ext_container?.children[0].children ?? []).map((ext) => {
        const oid = oid_of(ext.children[0].content);
        const critical = ext.children[1]?.tag === U.BOOLEAN ? ext.children[1].content[0] !== 0 : false;
        const value = ext.children[ext.children.length - 1].content;
        let lines: string[];
        try {
            lines = EXTENSIONS[oid] ? EXTENSIONS[oid](der(value)) : [hex(value)];
        } catch {
            lines = [hex(value)];
        }
        return { oid, name: oid_name(oid), critical, lines, hex: hex(value) };
    });

    const sig_alg_name = oid_name(oid_of(sig_alg.children[0].content));
    const basic = extensions.find((e) => e.oid === "2.5.29.19");
    const eku = (ext_container?.children[0].children ?? []).find((e) => oid_of(e.children[0].content) === "2.5.29.37");
    const x509 = new X509Certificate(raw);

    return {
        pem: x509.toString(),
        version,
        serial: hex(serial, ""),
        signature_algorithm: sig_alg_name,
        signature_hash: SIGNATURE_HASH[sig_alg_name] ?? null,
        issuer,
        issuer_dn: dn_of(issuer),
        subject,
        subject_dn: dn_of(subject),
        common_name: subject.find((a) => a.short === "CN")?.value ?? dn_of(subject),
        not_before: time_of(validity.children[0]),
        not_after: time_of(validity.children[1]),
        public_key: public_key_of(spki_node, spki_node.raw),
        extensions,
        purposes: eku ? der(eku.children[eku.children.length - 1].content).children.map((c) => oid_name(oid_of(c.content))) : [],
        is_ca: !!basic?.lines[0]?.includes("=CA"),
        self_signed: x509.checkIssued(x509),
        thumbprint_sha1: createHash("sha1").update(raw).digest("hex"),
        thumbprint_sha256: createHash("sha256").update(raw).digest("hex"),
        signature_value: hex(sig.content.subarray(1)),
    };
};
