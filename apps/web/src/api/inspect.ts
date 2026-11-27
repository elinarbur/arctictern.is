import { ac_item, x509_path, type ViewerItem, type ViewerRows } from "@/src/api/viewer";
import { find_credential, list_authorities, type AuthorityRow, type CredentialRow } from "@/src/api/store";
import { oid_name } from "@/src/portal/auth/x509-decode";
import {
    decodeCert,
    encodeCertDetailed,
    inspectSignedData,
    parseAttributeCertificate,
    pemBlocks,
    toDer,
    toPem,
    x509,
    type EncodeResult,
    type SignedDataInfo,
} from "@arctictern/x509";
import { createHash, createPublicKey } from "crypto";

/**
 * Looking at certificates pasted into Bakvinnsla (Verkfærakassi → Skilríki): PEM, base64 DER or our x509url
 * encoding (src/x509url.ts in @arctictern/x509), as certificates, attribute certificates, CSRs or CMS signed
 * messages. Groups them into certification paths for the viewer (views/portal/api/viewer.ejs), encodes each one,
 * and says which are our own API keys or CAs.
 */

export type Kind = "certificate" | "attribute_certificate" | "csr" | "cms";
export const PEM_LABELS: Record<Kind, string> = {
    certificate: "CERTIFICATE",
    attribute_certificate: "ATTRIBUTE CERTIFICATE",
    csr: "CERTIFICATE REQUEST",
    cms: "CMS",
};

export type InputObject = { der: Buffer; source: "pem" | "base64" | "x509url"; kind: Kind };
export type ParseError = "empty" | "unreadable" | "unknown" | "too_many";

const MAX_OBJECTS = 12;
const X509URL = /^[RDEB][A-Za-z0-9_-]{16,}$/;

/** What kind of PKI object some DER is, or null. */
export const detect = (der: Uint8Array): Kind | null => {
    try {
        if (inspectSignedData(der)) return "cms";
    } catch {
        // not CMS
    }
    try {
        new x509.X509Certificate(new Uint8Array(der));
        return "certificate";
    } catch {
        // not a certificate
    }
    try {
        new x509.Pkcs10CertificateRequest(new Uint8Array(der));
        return "csr";
    } catch {
        // not a CSR
    }
    try {
        parseAttributeCertificate(der);
        return "attribute_certificate";
    } catch {
        return null;
    }
};

/**
 * Everything in the pasted text: PEM blocks (any label), or whitespace-separated base64 DER / x509url values.
 * "Authorization: x509 …" around a value is ignored.
 */
export const parse_input = (text: string): { ok: true; objects: InputObject[] } | { ok: false; error: ParseError } => {
    const raw: { der: Buffer; source: InputObject["source"] }[] = [];
    try {
        if (/-----BEGIN [A-Z0-9 ]+-----/.test(text)) {
            for (const m of text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]+?)-----END \1-----/g)) {
                raw.push({ der: Buffer.from(m[2].replace(/\s+/g, ""), "base64"), source: "pem" });
            }
        } else {
            const tokens = text
                .replace(/authorization\s*:/gi, " ")
                .split(/[\s,;"']+/)
                .filter((t) => t && !/^x509$/i.test(t));
            for (const t of tokens) raw.push(X509URL.test(t) ? { der: decodeCert(t), source: "x509url" } : { der: toDer(t), source: "base64" });
        }
    } catch {
        return { ok: false, error: "unreadable" };
    }
    if (!raw.length) return { ok: false, error: "empty" };
    if (raw.length > MAX_OBJECTS) return { ok: false, error: "too_many" };
    const objects: InputObject[] = [];
    for (const r of raw) {
        const kind = detect(r.der);
        if (!kind) return { ok: false, error: "unknown" };
        objects.push({ ...r, kind });
    }
    return { ok: true, objects };
};

// ---- Recognising our own ----------------------------------------------------------------------------

export type Recognition =
    | { kind: "credential"; credential: CredentialRow }
    | { kind: "authority"; authority: AuthorityRow }
    | { kind: "authority_csr"; authority: AuthorityRow }
    | { kind: "issued_unregistered"; authority: AuthorityRow }
    | { kind: "signed_by"; credential: CredentialRow };

const sha256 = (der: Uint8Array) => createHash("sha256").update(der).digest("hex");
const aki_of = (cert: x509.X509Certificate) => {
    const aki = cert.getExtension(x509.AuthorityKeyIdentifierExtension);
    return aki?.keyId ? aki.keyId.toLowerCase() : null;
};

const recognize_cert = async (der: Uint8Array, authorities: AuthorityRow[]): Promise<Recognition | null> => {
    const fp = sha256(der);
    const credential = await find_credential({ fingerprint: fp });
    if (credential) return { kind: "credential", credential };
    const ca = authorities.find((a) => a.certificate && pemBlocks(a.certificate).some((b) => sha256(b) === fp));
    if (ca) return { kind: "authority", authority: ca };
    const aki = aki_of(new x509.X509Certificate(new Uint8Array(der)));
    const issuer = aki ? authorities.find((a) => a.certificate && a.key_id === aki) : null;
    return issuer ? { kind: "issued_unregistered", authority: issuer } : null;
};

// ---- Viewer items for CSRs and CMS ------------------------------------------------------------------

/** Labels for the rows below, from t.portal.cert_tool.rows. */
export type RowLabels = Record<string, string>;
type Row = [string, string, boolean?];

const EXTRA_OIDS: Record<string, string> = {
    "1.2.840.113549.1.7.1": "data",
    "1.2.840.113549.1.7.2": "signedData",
    "1.2.840.113549.1.9.3": "contentType",
    "1.2.840.113549.1.9.4": "messageDigest",
    "1.2.840.113549.1.9.5": "signingTime",
    "1.2.840.113549.1.9.52": "CMSAlgorithmProtection",
    "2.16.840.1.101.3.4.2.1": "sha256",
    "2.16.840.1.101.3.4.2.2": "sha384",
    "2.16.840.1.101.3.4.2.3": "sha512",
    "1.3.14.3.2.26": "sha1",
};
const name_of = (oid: string) => EXTRA_OIDS[oid] ?? oid_name(oid);
const with_oid = (oid: string) => (name_of(oid) === oid ? oid : `${name_of(oid)} (${oid})`);
const dn_lines = (dn: string) => dn.split(/,\s*(?=[A-Za-z0-9.]+=)/).map((p) => p.replace("=", " = ")).join("\n");
const cn_of = (dn: string) => /(?:^|,\s*)CN=((?:\\.|[^,])+)/.exec(dn)?.[1]?.replace(/\\(.)/g, "$1") ?? dn;
const thumbs = (der: Uint8Array, l: RowLabels): Row[] => [
    [l.thumbprint_sha1, createHash("sha1").update(der).digest("hex"), true],
    [l.thumbprint_sha256, sha256(der), true],
];

const key_desc = (spki: ArrayBuffer) => {
    try {
        const k = createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" });
        const d = k.asymmetricKeyDetails ?? {};
        return [k.asymmetricKeyType?.toUpperCase(), d.namedCurve, d.modulusLength && `${d.modulusLength} bits`].filter(Boolean).join(" ");
    } catch {
        return "?";
    }
};

/** A requested extension, briefly. */
const describe_extension = (e: x509.Extension): string[] => {
    if (e instanceof x509.BasicConstraintsExtension) return [`CA: ${e.ca ? "TRUE" : "FALSE"}${e.pathLength !== undefined ? `, pathlen ${e.pathLength}` : ""}`];
    if (e instanceof x509.KeyUsagesExtension) {
        const names = Object.entries(x509.KeyUsageFlags).filter(([, v]) => typeof v === "number" && v && e.usages & (v as number)).map(([k]) => k);
        return [names.join(", ")];
    }
    if (e instanceof x509.SubjectKeyIdentifierExtension) return [e.keyId];
    if (e instanceof x509.ExtendedKeyUsageExtension) return e.usages.map((u) => name_of(String(u)));
    if (e instanceof x509.SubjectAlternativeNameExtension) return e.names.items.map((n) => `${n.type}: ${n.value}`);
    return [Buffer.from(e.value).toString("hex")];
};

const csr_item = async (der: Buffer, l: RowLabels, download: string): Promise<ViewerRows> => {
    const csr = new x509.Pkcs10CertificateRequest(new Uint8Array(der));
    const valid = await csr.verify().catch(() => false);
    return {
        kind: "rows",
        key: sha256(der),
        title: cn_of(csr.subject) || "CSR",
        status: valid ? "ok" : "bad_signature",
        download,
        type_label: l.csr,
        rows: [
            [l.subject, dn_lines(csr.subject)],
            [l.public_key, key_desc(csr.publicKey.rawData)],
            [l.key_id, Buffer.from(await csr.publicKey.getKeyIdentifier()).toString("hex"), true],
            [l.signature_algorithm, [csr.signatureAlgorithm.name, (csr.signatureAlgorithm as { hash?: { name: string } }).hash?.name].filter(Boolean).join(" ")],
            [l.signature_valid, valid ? l.yes : l.no],
        ],
        extensions: csr.extensions.map((e) => ({ oid: e.type, name: name_of(e.type), critical: e.critical, lines: describe_extension(e) })),
        tail: [...thumbs(der, l), [l.signature_value, Buffer.from(csr.signature).toString("hex"), true]],
        summary: { issued_to: cn_of(csr.subject) || "—", issued_by: l.self_request, valid: null, purposes: [] },
    };
};

const cms_item = (der: Buffer, info: SignedDataInfo, l: RowLabels, download: string, signer: string | null): ViewerRows => {
    const sid = info.sid ? ("subjectKeyIdentifier" in info.sid ? `SKI ${info.sid.subjectKeyIdentifier}` : `${info.sid.issuer}\n#${info.sid.serial}`) : "—";
    const content = info.content ? Buffer.from(info.content) : null;
    const printable = content && /^[\t\n\r\x20-\x7e -￿]*$/.test(content.toString("utf8")) ? content.toString("utf8") : null;
    return {
        kind: "rows",
        key: sha256(der),
        title: signer ?? l.cms,
        status: "ok",
        download,
        type_label: l.cms,
        rows: [
            [l.content_type, with_oid(info.contentType)],
            [l.detached, info.detached ? l.detached_yes : l.no],
            ...(content ? ([[l.content, printable ? printable.slice(0, 2000) : `${content.length} B: ${content.subarray(0, 64).toString("hex")}…`, true]] as Row[]) : []),
            [l.signers, String(info.signerCount)],
            [l.signer_id, sid, true],
            [l.digest_algorithm, info.digestAlgorithm ? with_oid(info.digestAlgorithm) : "—"],
            [l.signature_algorithm, info.signatureAlgorithm ? with_oid(info.signatureAlgorithm) : "—"],
            ...(info.signingTime ? ([[l.signing_time, info.signingTime.toISOString().replace("T", " ").slice(0, 19) + " UTC"]] as Row[]) : []),
            [l.signed_attributes, info.signedAttributes.map(name_of).join("\n") || "—"],
            [l.certificates, String(info.certificates.length)],
        ],
        extensions: [],
        tail: [...thumbs(der, l), ...(info.signatureValue ? ([[l.signature_value, info.signatureValue, true]] as Row[]) : [])],
        summary: { issued_to: signer ?? "—", issued_by: "—", valid: info.signingTime ? [info.signingTime, info.signingTime] : null, purposes: [l.cms_purpose] },
    };
};

// ---- Groups -----------------------------------------------------------------------------------------

/** An item, and what it is to us if it's one of ours. */
export type InspectedItem = ViewerItem & { recognition?: Recognition };

/** Orders certificates into chains: each starts with one that issued none of the others. */
const chains = (certs: Buffer[]): Buffer[][] => {
    const parsed = certs.map((der) => ({ der, cert: new x509.X509Certificate(new Uint8Array(der)) }));
    const left = [...parsed];
    const out: Buffer[][] = [];
    while (left.length) {
        const leaf = left.find((c) => !left.some((o) => o !== c && o.cert.issuer === c.cert.subject && o.cert.subject !== o.cert.issuer)) ?? left[0];
        const chain = [leaf];
        left.splice(left.indexOf(leaf), 1);
        for (;;) {
            const last = chain[chain.length - 1];
            if (last.cert.subject === last.cert.issuer) break;
            const parent = left.find((c) => c.cert.subject === last.cert.issuer);
            if (!parent) break;
            chain.push(parent);
            left.splice(left.indexOf(parent), 1);
        }
        out.push(chain.map((c) => c.der));
    }
    return out;
};

/** The rest of the path from our own CA, when the top of a chain was issued by one of them. */
const our_completion = (top: Buffer, authorities: AuthorityRow[]): Buffer[] => {
    const cert = new x509.X509Certificate(new Uint8Array(top));
    if (cert.subject === cert.issuer) return [];
    const aki = aki_of(cert);
    const ca = authorities.find((a) => a.certificate && (aki ? a.key_id === aki : new x509.X509Certificate(a.certificate).subject === cert.issuer));
    if (!ca?.certificate) return [];
    const ca_der = pemBlocks(ca.certificate)[0];
    if (sha256(ca_der) === sha256(top)) return [];
    return [ca_der, ...pemBlocks(ca.chain ?? "")];
};

export type Inspected = {
    groups: { title: string; type_label: string; items: InspectedItem[] }[];
    encoded: { kind: Kind; title: string; source: InputObject["source"]; result: EncodeResult; pem: string; header: boolean }[];
};

/**
 * Everything the tool page shows for some objects. `download(der, kind)` makes a download link for one object.
 */
export const inspect = async (objects: InputObject[], l: RowLabels, kind_labels: Record<Kind, string>, download: (der: Uint8Array, kind: Kind) => string): Promise<Inspected> => {
    const authorities = await list_authorities();
    const groups: Inspected["groups"] = [];
    const note = async (item: ViewerItem, der: Uint8Array): Promise<InspectedItem> => {
        const r = await recognize_cert(der, authorities);
        return r ? { ...item, recognition: r } : item;
    };
    const cert_path = async (ders: Buffer[]) => {
        const full = [...ders, ...our_completion(ders[ders.length - 1], authorities)];
        const items = x509_path(full, full.map((d) => download(d, "certificate")));
        return Promise.all(items.map((item, i) => note(item, full[i])));
    };

    // Certificates pasted together are looked at as chains.
    const certs = objects.filter((o) => o.kind === "certificate").map((o) => o.der);
    for (const chain of chains(certs)) {
        const items = await cert_path(chain);
        groups.push({ title: items[0].title, type_label: kind_labels.certificate, items });
    }
    for (const o of objects) {
        if (o.kind === "attribute_certificate") {
            const parsed = parseAttributeCertificate(o.der);
            const issuer = authorities.find((a) => a.certificate && a.key_id === parsed.authorityKeyId?.toLowerCase());
            const ac = await ac_item(new Uint8Array(o.der), issuer?.certificate ?? null, download(o.der, o.kind));
            const credential = await find_credential({ fingerprint: sha256(o.der) });
            const recognition: Recognition | null = credential ? { kind: "credential", credential } : issuer ? { kind: "issued_unregistered", authority: issuer } : null;
            if (credential?.revoked_at && credential.revoked_at <= new Date()) ac.status = "revoked";
            const rest = issuer?.certificate ? await cert_path([pemBlocks(issuer.certificate)[0], ...pemBlocks(issuer.chain ?? "")]) : [];
            groups.push({ title: ac.title, type_label: kind_labels.attribute_certificate, items: [recognition ? { ...ac, recognition } : ac, ...rest] });
        } else if (o.kind === "csr") {
            const item = await csr_item(o.der, l, download(o.der, o.kind));
            // One of our CAs' requests (to sign with your own root): the same request, or a request for its key.
            const key_id = item.rows.find((r) => r[0] === l.key_id)?.[1];
            const a =
                authorities.find((x) => x.csr && sha256(pemBlocks(x.csr, "CERTIFICATE REQUEST")[0]) === item.key) ??
                (key_id ? authorities.find((x) => x.key_id === key_id) : undefined);
            groups.push({ title: item.title, type_label: kind_labels.csr, items: [a ? { ...item, recognition: { kind: "authority_csr", authority: a } } : item] });
        } else if (o.kind === "cms") {
            const info = inspectSignedData(o.der)!;
            const by = info.sid
                ? await find_credential("subjectKeyIdentifier" in info.sid ? { key_id: info.sid.subjectKeyIdentifier } : { serial: info.sid.serial })
                : null;
            const item = cms_item(o.der, info, l, download(o.der, o.kind), by?.name ?? null);
            const embedded = chains(info.certificates.map((c) => Buffer.from(c)));
            const rest = (await Promise.all(embedded.map(cert_path))).flat();
            groups.push({ title: item.title, type_label: kind_labels.cms, items: [by ? { ...item, recognition: { kind: "signed_by", credential: by } } : item, ...rest] });
        }
    }

    const encoded = objects.map((o) => {
        const parsed_title =
            o.kind === "certificate"
                ? cn_of(new x509.X509Certificate(new Uint8Array(o.der)).subject)
                : o.kind === "csr"
                  ? cn_of(new x509.Pkcs10CertificateRequest(new Uint8Array(o.der)).subject)
                  : o.kind === "attribute_certificate"
                    ? cn_of(parseAttributeCertificate(o.der).holders[0] ?? "")
                    : kind_labels.cms;
        return {
            kind: o.kind,
            title: parsed_title,
            source: o.source,
            result: encodeCertDetailed(o.der),
            pem: toPem(o.der, PEM_LABELS[o.kind]),
            // What goes in "Authorization: x509 …": bearer tokens and signed requests.
            header: o.kind === "attribute_certificate" || o.kind === "cms",
        };
    });
    return { groups, encoded };
};
