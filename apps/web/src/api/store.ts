import { db, is_id, new_id } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";

/**
 * API CAs and the credentials they've issued. Postgres via Prisma, or in memory in demo mode (lost on restart,
 * like the rest of the sample data). A credential is only accepted while its row here is active: revoking is
 * setting `revoked_at`.
 */

export type AuthorityKind = "SELF_SIGNED" | "EXTERNAL";

export type AuthorityRow = {
    id: string;
    kind: AuthorityKind;
    name: string;
    /** Null while an EXTERNAL CA waits for its signed certificate. */
    certificate: string | null;
    csr: string | null;
    chain: string | null;
    /** Encrypted PKCS#8 PEM (src/settings/secrets.ts). */
    private_key: string;
    key_type: string | null;
    key_id: string;
    active: boolean;
    is_default: boolean;
    not_after: Date | null;
    created_at: Date;
};

/** A CA that can sign right now: has its certificate, is switched on, and hasn't expired. */
export const can_issue = (a: AuthorityRow, now = new Date()) => !!a.certificate && a.active && !!a.not_after && a.not_after > now;

export type CredentialKind = "CLIENT_CERTIFICATE" | "ATTRIBUTE_CERTIFICATE";

export type CredentialRow = {
    id: string;
    kind: CredentialKind;
    name: string;
    description: string | null;
    authority_id: string;
    holder_dn: string;
    roles: string[];
    groups: string[];
    audience: string[];
    serial: string;
    fingerprint: string;
    key_id: string | null;
    certificate: string | null;
    /** Attribute certificates: the token (PEM), encrypted. */
    token: string | null;
    key_source: string | null;
    allow_mtls: boolean;
    allow_signed: boolean;
    /** The holder may renew itself within `renew_days` of expiry (client certificates). */
    allow_renew: boolean;
    renew_days: number;
    renewed_from_id: string | null;
    not_before: Date;
    not_after: Date;
    revoked_at: Date | null;
    last_used_at: Date | null;
    last_used_via: string | null;
    created_at: Date;
    created_by: string | null;
};

export type NewCredential = Omit<CredentialRow, "id" | "revoked_at" | "last_used_at" | "last_used_via" | "created_at">;

/** Revoked as of `now` (a renewal revokes its predecessor a little later, so revoked_at can be ahead). */
export const is_revoked = (c: Pick<CredentialRow, "revoked_at">, now = new Date()) => !!c.revoked_at && c.revoked_at <= now;

const demo = { authorities: [] as AuthorityRow[], credentials: [] as CredentialRow[] };

// ---- Authorities ----------------------------------------------------------------------------------

/** Every CA: the default first, then by when it was made. */
export const list_authorities = async (): Promise<AuthorityRow[]> => {
    const rows = demo_mode() ? [...demo.authorities] : await db().apiAuthority.findMany();
    return rows.sort((a, b) => Number(b.is_default) - Number(a.is_default) || +a.created_at - +b.created_at);
};

/** The CA new credentials come from unless another is chosen. */
export const default_authority = async (): Promise<AuthorityRow | null> => {
    const all = await list_authorities();
    return all.find((a) => a.is_default && can_issue(a)) ?? null;
};

/** A CA by its subject key identifier (only ones with a certificate can have signed anything). */
export const authority_by_key_id = async (key_id: string): Promise<AuthorityRow | null> => {
    const a = demo_mode() ? (demo.authorities.find((a) => a.key_id === key_id) ?? null) : await db().apiAuthority.findUnique({ where: { key_id } });
    return a?.certificate ? a : null;
};

export const get_authority = async (id: string): Promise<AuthorityRow | null> => {
    if (!is_id(id, "api_authority")) return null;
    if (demo_mode()) return demo.authorities.find((a) => a.id === id) ?? null;
    return db().apiAuthority.findUnique({ where: { id } });
};

export const create_authority = async (row: Omit<AuthorityRow, "id" | "created_at" | "active" | "is_default">, make_default: boolean): Promise<AuthorityRow> => {
    const data = { id: new_id("api_authority"), ...row, active: true, is_default: false };
    let created: AuthorityRow;
    if (demo_mode()) {
        created = { ...data, created_at: new Date() };
        demo.authorities.push(created);
    } else {
        created = await db().apiAuthority.create({ data });
    }
    if (make_default) await set_default_authority(created.id);
    return (await get_authority(created.id))!;
};

export const update_authority = async (id: string, data: Partial<Pick<AuthorityRow, "name" | "certificate" | "chain" | "key_id" | "not_after" | "active">>) => {
    if (demo_mode()) {
        const a = demo.authorities.find((a) => a.id === id);
        if (a) Object.assign(a, data);
        return;
    }
    await db().apiAuthority.update({ where: { id }, data });
};

export const set_default_authority = async (id: string) => {
    if (demo_mode()) {
        for (const a of demo.authorities) a.is_default = a.id === id;
        return;
    }
    await db().$transaction([
        db().apiAuthority.updateMany({ where: { is_default: true, NOT: { id } }, data: { is_default: false } }),
        db().apiAuthority.update({ where: { id }, data: { is_default: true } }),
    ]);
};

// ---- Credentials ----------------------------------------------------------------------------------

const by_newest = (a: CredentialRow, b: CredentialRow) => +b.created_at - +a.created_at;

export const list_credentials = async (): Promise<CredentialRow[]> => {
    if (demo_mode()) return [...demo.credentials].sort(by_newest);
    return db().apiCredential.findMany({ orderBy: { created_at: "desc" } });
};

export const get_credential = async (id: string): Promise<CredentialRow | null> => {
    if (!is_id(id, "api_credential")) return null;
    if (demo_mode()) return demo.credentials.find((c) => c.id === id) ?? null;
    return db().apiCredential.findUnique({ where: { id } });
};

/** Lookups used when authenticating: by DER fingerprint, serial or subject key identifier. */
export const find_credential = async (where: { fingerprint: string } | { serial: string } | { key_id: string }): Promise<CredentialRow | null> => {
    if (demo_mode()) {
        const [k, v] = Object.entries(where)[0] as [keyof CredentialRow, string];
        return demo.credentials.find((c) => c[k] === v) ?? null;
    }
    return db().apiCredential.findFirst({ where });
};

export const create_credential = async (row: NewCredential): Promise<CredentialRow> => {
    const data = { id: new_id("api_credential"), ...row };
    if (demo_mode()) {
        const created: CredentialRow = { ...data, revoked_at: null, last_used_at: null, last_used_via: null, created_at: new Date() };
        demo.credentials.push(created);
        return created;
    }
    return db().apiCredential.create({ data });
};

/** Revokes from `at` (now by default). Never pushes an earlier revocation later. */
export const revoke_credential = async (id: string, at = new Date()) => {
    if (demo_mode()) {
        const c = demo.credentials.find((c) => c.id === id);
        if (c && (!c.revoked_at || c.revoked_at > at)) c.revoked_at = at;
        return;
    }
    await db().apiCredential.updateMany({ where: { id, OR: [{ revoked_at: null }, { revoked_at: { gt: at } }] }, data: { revoked_at: at } });
};

export const set_renewal = async (id: string, allow_renew: boolean, renew_days: number) => {
    if (demo_mode()) {
        const c = demo.credentials.find((c) => c.id === id);
        if (c) Object.assign(c, { allow_renew, renew_days });
        return;
    }
    await db().apiCredential.update({ where: { id }, data: { allow_renew, renew_days } });
};

/** The credential that renewed this one, if any. */
export const renewal_of = async (id: string): Promise<CredentialRow | null> => {
    if (demo_mode()) return demo.credentials.find((c) => c.renewed_from_id === id) ?? null;
    return db().apiCredential.findFirst({ where: { renewed_from_id: id } });
};

/** Records use, at most once a minute per credential (it's informational, not worth a write per request). */
export const mark_used = async (c: CredentialRow, via: string) => {
    const now = new Date();
    if (c.last_used_at && now.getTime() - c.last_used_at.getTime() < 60_000 && c.last_used_via === via) return;
    if (demo_mode()) {
        const row = demo.credentials.find((x) => x.id === c.id);
        if (row) Object.assign(row, { last_used_at: now, last_used_via: via });
        return;
    }
    await db().apiCredential.update({ where: { id: c.id }, data: { last_used_at: now, last_used_via: via } });
};
