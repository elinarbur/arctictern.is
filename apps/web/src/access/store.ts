import { compile } from "@/src/access/match";
import { demo_mode } from "@/src/payments/store";
import { db, is_id, new_id } from "@arctictern/db";

/**
 * Access rules and the logins they accept (Aðgangsstýring, Bakvinnsla → Stillingar → Aðgangur). Postgres via
 * Prisma, or in memory in demo mode. The gate (src/access/gate.ts) reads them through `active_rules`, cached in
 * memory: dropped on every write here, and re-read at least every RELOAD_MS (for writes from another instance).
 */

export type RuleAction = "ALLOW" | "AUTH";

export type RuleRow = {
    id: string;
    position: number;
    pattern: string;
    action: RuleAction;
    credential_ids: string[];
    realm: string | null;
    enabled: boolean;
    note: string | null;
    created_at: Date;
    updated_at: Date;
};

export type CredentialRow = {
    id: string;
    name: string;
    username: string;
    password_hash: string;
    created_at: Date;
    updated_at: Date;
};

const demo = { rules: [] as RuleRow[], credentials: [] as CredentialRow[] };

// ---- Cache for the gate -----------------------------------------------------------------------------

export type CompiledRule = RuleRow & { re: RegExp; credentials: CredentialRow[] };

const RELOAD_MS = 30_000;
let cache: { at: number; rules: CompiledRule[] } | null = null;
let generation = 0;

/** Bumped on every write: the gate forgets logins it had verified when this changes. */
export const access_generation = () => generation;

const changed = () => {
    cache = null;
    generation++;
};

/**
 * The enabled rules in order, with their patterns compiled and credentials attached. On a read error the last
 * good copy is used; with none, the error is thrown (and the gate fails closed).
 */
export const active_rules = async (): Promise<CompiledRule[]> => {
    if (cache && Date.now() - cache.at < RELOAD_MS) return cache.rules;
    try {
        const [rules, credentials] = await Promise.all([list_rules(), list_credentials()]);
        const by_id = new Map(credentials.map((c) => [c.id, c]));
        const compiled = rules
            .filter((r) => r.enabled)
            .map((r) => ({ ...r, re: compile(r.pattern), credentials: r.credential_ids.map((id) => by_id.get(id)).filter((c): c is CredentialRow => !!c) }));
        cache = { at: Date.now(), rules: compiled };
        return compiled;
    } catch (err) {
        if (cache) {
            console.error("[access] could not re-read rules, using the last copy:", err);
            cache.at = Date.now();
            return cache.rules;
        }
        throw err;
    }
};

// ---- Rules ------------------------------------------------------------------------------------------

const by_position = (a: RuleRow, b: RuleRow) => a.position - b.position || +a.created_at - +b.created_at;

export const list_rules = async (): Promise<RuleRow[]> => {
    const rows = demo_mode() ? demo.rules.map((r) => ({ ...r })) : ((await db().accessRule.findMany()) as RuleRow[]);
    return rows.sort(by_position);
};

export const get_rule = async (id: string): Promise<RuleRow | null> => {
    if (!is_id(id, "access_rule")) return null;
    if (demo_mode()) return demo.rules.find((r) => r.id === id) ?? null;
    return (await db().accessRule.findUnique({ where: { id } })) as RuleRow | null;
};

export type RuleInput = Pick<RuleRow, "pattern" | "action" | "credential_ids" | "realm" | "enabled" | "note">;

/** Adds a rule at `position` (1-based; past the end or null = last). */
export const create_rule = async (data: RuleInput, position: number | null) => {
    const rules = await list_rules();
    const at = position === null ? rules.length : Math.max(0, Math.min(rules.length, position - 1));
    const row = { id: new_id("access_rule"), position: at + 1, ...data };
    if (demo_mode()) demo.rules.push({ ...row, created_at: new Date(), updated_at: new Date() });
    else await db().accessRule.create({ data: row });
    const ids = rules.map((r) => r.id);
    ids.splice(at, 0, row.id);
    await renumber(ids);
    changed();
    return row.id;
};

export const update_rule = async (id: string, data: Partial<RuleInput>) => {
    if (demo_mode()) {
        const r = demo.rules.find((r) => r.id === id);
        if (r) Object.assign(r, data, { updated_at: new Date() });
    } else {
        await db().accessRule.update({ where: { id }, data });
    }
    changed();
};

export const delete_rule = async (id: string) => {
    if (demo_mode()) demo.rules = demo.rules.filter((r) => r.id !== id);
    else await db().accessRule.delete({ where: { id } });
    await renumber((await list_rules()).map((r) => r.id));
    changed();
};

/** Moves a rule one place up (-1) or down (+1), or to `to` (1-based). */
export const move_rule = async (id: string, by: number | { to: number }) => {
    const ids = (await list_rules()).map((r) => r.id);
    const from = ids.indexOf(id);
    if (from < 0) return;
    const to = Math.max(0, Math.min(ids.length - 1, typeof by === "number" ? from + by : by.to - 1));
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    await renumber(ids);
    changed();
};

/** Positions 1..n in the given order. */
const renumber = async (ids: string[]) => {
    if (demo_mode()) {
        ids.forEach((id, i) => {
            const r = demo.rules.find((r) => r.id === id);
            if (r) r.position = i + 1;
        });
        return;
    }
    await db().$transaction(ids.map((id, i) => db().accessRule.update({ where: { id }, data: { position: i + 1 } })));
};

// ---- Credentials ------------------------------------------------------------------------------------

export const list_credentials = async (): Promise<CredentialRow[]> => {
    const rows = demo_mode() ? demo.credentials.map((c) => ({ ...c })) : ((await db().accessCredential.findMany()) as CredentialRow[]);
    return rows.sort((a, b) => a.name.localeCompare(b.name, "is"));
};

export const get_credential = async (id: string): Promise<CredentialRow | null> => {
    if (!is_id(id, "access_credential")) return null;
    if (demo_mode()) return demo.credentials.find((c) => c.id === id) ?? null;
    return (await db().accessCredential.findUnique({ where: { id } })) as CredentialRow | null;
};

export type CredentialInput = Pick<CredentialRow, "name" | "username" | "password_hash">;

export const create_credential = async (data: CredentialInput) => {
    const row = { id: new_id("access_credential"), ...data };
    if (demo_mode()) demo.credentials.push({ ...row, created_at: new Date(), updated_at: new Date() });
    else await db().accessCredential.create({ data: row });
    changed();
    return row.id;
};

export const update_credential = async (id: string, data: Partial<CredentialInput>) => {
    if (demo_mode()) {
        const c = demo.credentials.find((c) => c.id === id);
        if (c) Object.assign(c, data, { updated_at: new Date() });
    } else {
        await db().accessCredential.update({ where: { id }, data });
    }
    changed();
};

/** Deletes a login and takes it off the rules that accepted it. */
export const delete_credential = async (id: string) => {
    if (demo_mode()) {
        demo.credentials = demo.credentials.filter((c) => c.id !== id);
        for (const r of demo.rules) r.credential_ids = r.credential_ids.filter((x) => x !== id);
    } else {
        const affected = await db().accessRule.findMany({ where: { credential_ids: { has: id } }, select: { id: true, credential_ids: true } });
        await db().$transaction([
            ...affected.map((r) => db().accessRule.update({ where: { id: r.id }, data: { credential_ids: r.credential_ids.filter((x) => x !== id) } })),
            db().accessCredential.delete({ where: { id } }),
        ]);
    }
    changed();
};
