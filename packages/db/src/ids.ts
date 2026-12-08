import { randomBytes } from "crypto";

/**
 * Record ids: `<prefix>_<uuidv7>`, the UUID as 32 lower-case hex digits without hyphens, e.g.
 *
 *   inv_0193a4b2c3d47e8f9a0b1c2d3e4f5a6b
 *
 * - The prefix says what the id is, in logs, URLs, support emails and database dumps alike.
 * - UUIDv7 starts with a millisecond timestamp, so ids sort by creation time and index well.
 * - Underscore: a double click selects the whole id.
 *
 * Ids are made here, never by the database: the schema has no id defaults, so every insert has to pass
 * `id: new_id("...")`, and TypeScript enforces that.
 *
 * Ids are not secrets. Anything that must be unguessable in a public URL has its own random token column
 * (payment link `token`, invoice `pay_token`, webhook endpoint `token`).
 *
 * Prefixes (add new models here, and keep them unique):
 */
export const ID_PREFIXES = {
    /** payment_links: pay-by-link requests */
    payment_link: "plink",
    /** payments: card payment attempts */
    payment: "pay",
    /** attachments: files with payment links / payments */
    attachment: "att",
    /** prefixes: IP networks (DCIM) */
    ip_prefix: "net",
    /** ip_addresses (DCIM) */
    ip_address: "ip",
    /** virtual_machines (DCIM) */
    virtual_machine: "vm",
    /** dns_environments (DCIM): where zones are served, and which connector syncs them */
    dns_environment: "dnsenv",
    /** dns_zones (DCIM) */
    dns_zone: "zone",
    /** dns_records (DCIM) */
    dns_record: "dnsrr",
    /** dns_default_records (DCIM): records new zones in an environment start with */
    dns_default_record: "dnsdef",
    /** webhook_endpoints: webhook explorer URLs */
    webhook_endpoint: "hook",
    /** webhook_requests: requests received on them */
    webhook_request: "hookreq",
    /** customers */
    customer: "cus",
    /** contacts */
    contact: "con",
    /** invoices */
    invoice: "inv",
    /** invoice_lines */
    invoice_line: "invl",
    /** verifone_credentials: Verifone API users */
    verifone_credential: "vfcred",
    /** verifone_contracts: acquiring setups per currency */
    verifone_contract: "vfcon",
    /** api_authorities: CAs that issue API credentials */
    api_authority: "apica",
    /** api_credentials: API keys (client certificates and attribute certificates) */
    api_credential: "apikey",
    /** status_systems: what the public status page (Upplýsingaborð) lists */
    status_system: "stsys",
    /** status_incidents: incidents and scheduled maintenance on the status page */
    status_incident: "stinc",
    /** status_updates: the timeline of an incident */
    status_update: "stupd",
    /** access_rules: basic auth rules for public routes (Aðgangsstýring) */
    access_rule: "arule",
    /** access_credentials: logins those rules accept */
    access_credential: "acred",
    /** upload_links: links people upload files to (/senda/<token>) */
    upload_link: "uplink",
    /** upload_files: files uploaded to them */
    upload_file: "upfile",
    /** secret_links: secrets asked for or shared (/leyndarmal/<token>) */
    secret_link: "secret",
    /** signing_authorities: CAs that issue document signing certificates */
    signing_authority: "sigca",
    /** signing_certificates: document signing certificates */
    signing_certificate: "sigcert",
    /** document_signatures: log of documents signed in Bakvinnsla */
    document_signature: "docsig",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/** 16 bytes of UUIDv7 (RFC 9562): 48-bit Unix milliseconds, version 7, variant 10, the rest random. */
export const uuidv7 = (now = Date.now()) => {
    const b = randomBytes(16);
    b.writeUIntBE(now, 0, 6);
    b[6] = (b[6] & 0x0f) | 0x70;
    b[8] = (b[8] & 0x3f) | 0x80;
    return b;
};

/** A new id for a record of `kind`, e.g. new_id("invoice") -> "inv_0193a4b2...". */
export const new_id = (kind: IdKind) => `${ID_PREFIXES[kind]}_${uuidv7().toString("hex")}`;

const PATTERN = /^([a-z]+)_([0-9a-f]{32})$/;

/** Whether `value` looks like an id of `kind` (cheap check before a database lookup). */
export const is_id = (value: unknown, kind: IdKind): value is string => {
    const m = typeof value === "string" ? PATTERN.exec(value) : null;
    return !!m && m[1] === ID_PREFIXES[kind];
};

/** When an id was made (from its UUIDv7 timestamp), or null if it isn't one of ours. */
export const id_time = (value: string) => {
    const m = PATTERN.exec(value);
    return m ? new Date(parseInt(m[2].slice(0, 12), 16)) : null;
};
