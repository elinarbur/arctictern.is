import { db, is_id, new_id } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";

/**
 * API CAs and the credentials they've issued. Postgres via Prisma, or in memory in demo mode (lost on restart,
 * like the rest of the sample data). A credential is only accepted while its row here is active: revoking is
 * setting `revoked_at`.
 */

export type AuthorityRow = {
    id: string;
    name: string;
    certificate: string;
    /** Encrypted PKCS#8 PEM (src/settings/secrets.ts). */
    private_key: string;
    key_id: string;
    active: boolean;
    not_after: Date;
    created_at: Date;
};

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
    key_source: string | null;
    allow_mtls: boolean;
    allow_signed: boolean;
    not_before: Date;
    not_after: Date;
    revoked_at: Date | null;
    last_used_at: Date | null;
    last_used_via: string | null;
    created_at: Date;
    created_by: string | null;
};

export type NewCredential = Omit<CredentialRow, "id" | "revoked_at" | "last_used_at" | "last_used_via" | "created_at">;

const demo = { authorities: [] as AuthorityRow[], credentials: [] as CredentialRow[] };

// ---- Authorities ----------------------------------------------------------------------------------

export const list_authorities = async (): Promise<AuthorityRow[]> => {
    if (demo_mode()) return [...demo.authorities];
    return db().apiAuthority.findMany({ orderBy: { created_at: "asc" } });
};

export const active_authority_row = async (): Promise<AuthorityRow | null> => {
    if (demo_mode()) return demo.authorities.find((a) => a.active) ?? null;
    return db().apiAuthority.findFirst({ where: { active: true }, orderBy: { created_at: "desc" } });
};

export const authority_by_key_id = async (key_id: string): Promise<AuthorityRow | null> => {
    if (demo_mode()) return demo.authorities.find((a) => a.key_id === key_id) ?? null;
    return db().apiAuthority.findUnique({ where: { key_id } });
};

export const get_authority = async (id: string): Promise<AuthorityRow | null> => {
    if (demo_mode()) return demo.authorities.find((a) => a.id === id) ?? null;
    return db().apiAuthority.findUnique({ where: { id } });
};

export const create_authority = async (row: Omit<AuthorityRow, "id" | "created_at" | "active">): Promise<AuthorityRow> => {
    const data = { id: new_id("api_authority"), ...row, active: true };
    if (demo_mode()) {
        const created = { ...data, created_at: new Date() };
        demo.authorities.push(created);
        return created;
    }
    return db().apiAuthority.create({ data });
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

export const revoke_credential = async (id: string) => {
    const now = new Date();
    if (demo_mode()) {
        const c = demo.credentials.find((c) => c.id === id);
        if (c && !c.revoked_at) c.revoked_at = now;
        return;
    }
    await db().apiCredential.updateMany({ where: { id, revoked_at: null }, data: { revoked_at: now } });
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
