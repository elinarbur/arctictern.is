import { db, is_id, new_id } from "@arctictern/db";
import { ip_to_owner } from "@/src/dns/reverse";
import { build_rdata } from "@/src/dns/types";
import { demo_mode } from "@/src/payments/store";

/**
 * DNS environments, zones and records. Postgres via Prisma, or in-memory sample data in demo mode (like the rest
 * of DCIM). Every change to a zone or one of its records bumps the zone's SOA serial, which is how the agent on the
 * primary will know a zone needs reloading.
 *
 * Environments carry default records: new zones start with a copy, linked back to the default. A default that
 * isn't editable keeps its copies locked and in step with it (e.g. the environment's NS records).
 */

/** SOA settings: the environment has them all; a zone can override any of them (null = the environment's). */
export type Soa = {
    /** MNAME, absolute with the trailing dot. */
    primary_ns: string;
    /** RNAME as an email address. */
    contact: string;
    default_ttl: number;
    refresh: number;
    retry: number;
    expire: number;
    minimum: number;
};
export const SOA_KEYS = ["primary_ns", "contact", "default_ttl", "refresh", "retry", "expire", "minimum"] as const;
export type SoaOverrides = { [K in keyof Soa]: Soa[K] | null };

export type EnvironmentRecord = Soa & {
    id: string;
    name: string;
    description: string | null;
    connector: string;
    config: Record<string, unknown>;
    disallowed_types: string[];
    created_at: Date;
    updated_at: Date;
    updated_by: string | null;
};

export type EnvironmentInput = Soa & Pick<EnvironmentRecord, "name" | "description" | "connector" | "disallowed_types">;

export type ZoneRecord = SoaOverrides & {
    id: string;
    environment_id: string;
    name: string;
    description: string | null;
    serial: number;
    created_at: Date;
    updated_at: Date;
    updated_by: string | null;
};

export type ZoneInput = SoaOverrides & Pick<ZoneRecord, "environment_id" | "name" | "description">;

/** The SOA a zone actually has: its own overrides, the environment's values for the rest. */
export const effective_soa = (zone: SoaOverrides, env: Soa) => {
    const soa = { ...env } as Soa;
    const inherited = new Set<keyof Soa>();
    for (const k of SOA_KEYS) {
        if (zone[k] === null) inherited.add(k);
        else (soa as Record<string, unknown>)[k] = zone[k];
    }
    return { soa, inherited };
};

/** The parts of a record that describe it (shared by zone records and environment defaults). */
export type RecordInput = { name: string; type: string; ttl: number | null; data: string; fields: Record<string, string>; comment: string | null; metadata: string | null };

export type DnsRecordRow = RecordInput & { id: string; zone_id: string; default_record_id: string | null; created_at: Date; updated_at: Date };

export type DefaultRecordRow = RecordInput & { id: string; environment_id: string; editable: boolean; created_at: Date; updated_at: Date };

export class DuplicateZoneError extends Error {}
export class DuplicateEnvironmentError extends Error {}
/** Thrown when deleting an environment that still has zones. */
export class EnvironmentInUseError extends Error {}

/** The next SOA serial: YYYYMMDDnn for today, always higher than the current one. */
export const next_serial = (current: number, now = new Date()) => {
    const today = Number(now.toISOString().slice(0, 10).replace(/-/g, "")) * 100;
    return Math.max(current + 1, today);
};

const pick_input = (r: RecordInput): RecordInput => ({
    name: r.name,
    type: r.type,
    ttl: r.ttl,
    data: r.data,
    fields: r.fields,
    comment: r.comment,
    metadata: r.metadata,
});

// ---- Sample data ------------------------------------------------------------------------------------

type DemoData = { environments: EnvironmentRecord[]; defaults: DefaultRecordRow[]; zones: ZoneRecord[]; records: DnsRecordRow[] };

const demo = (() => {
    let data: DemoData | null = null;

    const seed = () => {
        const now = new Date();
        const built = (type: string, fields: Record<string, string>) => {
            const b = build_rdata(type, fields);
            if (!b.ok) throw new Error(`bad sample ${type}: ${JSON.stringify(b.errors)}`);
            return b;
        };
        const primary: EnvironmentRecord = {
            id: new_id("dns_environment"),
            name: "Hidden primary",
            description: "Knot DNS á hidden-primary.arctictern.is; aukaþjónar sækja svæðin þaðan.",
            connector: "knot",
            config: {},
            disallowed_types: ["SPF", "KEY", "NID", "L32", "L64", "LP"],
            primary_ns: "hidden-primary.arctictern.is.",
            contact: "hostmaster@arctictern.is",
            default_ttl: 3600,
            refresh: 14400,
            retry: 3600,
            expire: 1209600,
            minimum: 3600,
            created_at: now,
            updated_at: now,
            updated_by: null,
        };
        const def = (name: string, type: string, fields: Record<string, string>, editable: boolean, comment: string | null = null): DefaultRecordRow => {
            const b = built(type, fields);
            return { id: new_id("dns_default_record"), environment_id: primary.id, name, type: b.type, ttl: null, data: b.data, fields: b.fields, comment, metadata: null, editable, created_at: now, updated_at: now };
        };
        const ns1 = def("@", "NS", { target: "ns1.arctictern.is" }, false, "Opinber aukaþjónn");
        const ns2 = def("@", "NS", { target: "ns2.arctictern.is" }, false);
        const caa = def("@", "CAA", { flags: "0", tag: "issue", value: "letsencrypt.org" }, true);

        const zone = (name: string, description: string | null): ZoneRecord => ({
            id: new_id("dns_zone"),
            environment_id: primary.id,
            name,
            description,
            default_ttl: null,
            primary_ns: null,
            contact: null,
            refresh: null,
            retry: null,
            expire: null,
            minimum: null,
            serial: next_serial(0, now),
            created_at: now,
            updated_at: now,
            updated_by: null,
        });
        const records: DnsRecordRow[] = [];
        const rr = (z: ZoneRecord, name: string, type: string, fields: Record<string, string>, extra: Partial<DnsRecordRow> = {}) => {
            const b = built(type, fields);
            records.push({ id: new_id("dns_record"), zone_id: z.id, default_record_id: null, name, type: b.type, ttl: null, data: b.data, fields: b.fields, comment: null, metadata: null, created_at: now, updated_at: now, ...extra });
        };
        const from_default = (z: ZoneRecord, d: DefaultRecordRow) =>
            records.push({ ...pick_input(d), id: new_id("dns_record"), zone_id: z.id, default_record_id: d.id, created_at: now, updated_at: now });

        const main = zone("arctictern.is", "Aðallén");
        for (const d of [ns1, ns2, caa]) from_default(main, d);
        rr(main, "@", "A", { address: "198.51.100.2" });
        rr(main, "@", "AAAA", { address: "2001:db8:1000:20::10" });
        rr(main, "@", "MX", { preference: "10", exchange: "mail.arctictern.is" });
        rr(main, "@", "TXT", { text: "v=spf1 mx -all" });
        rr(main, "www", "CNAME", { target: "arctictern.is" });
        rr(main, "mail", "A", { address: "198.51.100.3" }, { ttl: 300, metadata: '{\n  "vm": "mail-01",\n  "owner": "kerfisrekstur"\n}' });
        rr(main, "mail", "AAAA", { address: "2001:db8:1000:20:21a:2bff:fe3c:4d5e" });
        rr(main, "pve-01", "AAAA", { address: "2001:db8:1000:20:be24:11ff:fe8a:13c2" }, { comment: "Proxmox hnútur" });
        rr(main, "sw-core", "AAAA", { address: "2001:db8:1000:20:2a0:c9ff:fe12:3456" });
        rr(main, "ns1", "A", { address: "198.51.100.5" });
        rr(main, "ns2", "A", { address: "203.0.113.53" }, { comment: "Hjá hýsingaraðila" });
        rr(main, "_dmarc", "TXT", { text: "v=DMARC1; p=reject; rua=mailto:dmarc@arctictern.is" });
        rr(main, "_xmpp-client._tcp", "SRV", { priority: "5", weight: "0", port: "5222", target: "mail.arctictern.is" });
        rr(main, "status", "CNAME", { target: "status.example.net" }, { comment: "Ytri þjónusta" });

        const reverse = zone("1.20.10.in-addr.arpa", "Netþjónar");
        for (const d of [ns1, ns2]) from_default(reverse, d);
        rr(reverse, "10", "PTR", { target: "web-01.int.arctictern.is" });
        rr(reverse, "11", "PTR", { target: "db-01.int.arctictern.is" });
        rr(reverse, "12", "PTR", { target: "mail-01.int.arctictern.is" });

        const reverse6 = zone("0.2.0.0.0.0.0.1.8.b.d.0.1.0.0.2.ip6.arpa", "Netþjónar (IPv6)");
        for (const d of [ns1, ns2]) from_default(reverse6, d);
        const ptr6 = (address: string, target: string, comment: string | null = null) =>
            rr(reverse6, ip_to_owner(address, reverse6.name)!, "PTR", { target }, { comment });
        ptr6("2001:db8:1000:20::10", "web-01.arctictern.is");
        ptr6("2001:db8:1000:20:21a:2bff:fe3c:4d5e", "mail-01.arctictern.is");
        ptr6("2001:db8:1000:20:be24:11ff:fe8a:13c2", "pve-01.arctictern.is");
        ptr6("2001:db8:1000:20:2a0:c9ff:fe12:3456", "sw-core.arctictern.is");
        ptr6("2001:db8:1000:20:5054:ff:fe12:3456", "test-vm.arctictern.is", "QEMU, staðbundið MAC");

        data = { environments: [primary], defaults: [ns1, ns2, caa], zones: [main, reverse, reverse6], records };
    };

    return {
        get: () => {
            if (!data) seed();
            return data!;
        },
    };
})();

const is_unique_violation = (err: unknown) => (err as { code?: string })?.code === "P2002";
const by_name = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, "is");
const json_fields = <T extends { fields: unknown }>(r: T) => ({ ...r, fields: (r.fields ?? {}) as Record<string, string> });

// ---- Environments ---------------------------------------------------------------------------------------

type DbEnvironment = Omit<EnvironmentRecord, "config"> & { config: unknown };
const env_row = (e: DbEnvironment): EnvironmentRecord => ({ ...e, config: (e.config ?? {}) as Record<string, unknown> });

export const list_environments = async (): Promise<EnvironmentRecord[]> => {
    if (demo_mode()) return [...demo.get().environments].sort(by_name);
    return (await db().dnsEnvironment.findMany()).map(env_row).sort(by_name);
};

export const get_environment = async (id: string): Promise<EnvironmentRecord | null> => {
    if (!is_id(id, "dns_environment")) return null;
    if (demo_mode()) return demo.get().environments.find((e) => e.id === id) ?? null;
    const e = await db().dnsEnvironment.findUnique({ where: { id } });
    return e ? env_row(e) : null;
};

export const create_environment = async (input: EnvironmentInput, by: string | null): Promise<EnvironmentRecord> => {
    const now = new Date();
    const env = { id: new_id("dns_environment"), ...input, updated_by: by };
    if (demo_mode()) {
        const d = demo.get();
        if (d.environments.some((e) => e.name === input.name)) throw new DuplicateEnvironmentError();
        const created = { ...env, config: {}, created_at: now, updated_at: now };
        d.environments.push(created);
        return created;
    }
    try {
        return env_row(await db().dnsEnvironment.create({ data: env }));
    } catch (err) {
        if (is_unique_violation(err)) throw new DuplicateEnvironmentError();
        throw err;
    }
};

export const update_environment = async (id: string, input: EnvironmentInput, by: string | null) => {
    // A copy: in demo mode the stored object itself is updated by the save.
    const found = await get_environment(id);
    const before = found ? { ...found } : null;
    await save_environment(id, input, by);
    // Zones that inherit a changed SOA value get a different zone file, so their serials go up.
    const changed = before ? SOA_KEYS.filter((k) => before[k] !== input[k]) : [];
    if (changed.length) {
        for (const z of await list_zones()) {
            if (z.environment_id === id && changed.some((k) => z[k] === null)) await touch(z.id, by);
        }
    }
};

const save_environment = async (id: string, input: EnvironmentInput, by: string | null) => {
    if (demo_mode()) {
        const d = demo.get();
        if (d.environments.some((e) => e.name === input.name && e.id !== id)) throw new DuplicateEnvironmentError();
        const e = d.environments.find((e) => e.id === id);
        if (e) Object.assign(e, input, { updated_at: new Date(), updated_by: by });
        return;
    }
    try {
        await db().dnsEnvironment.update({ where: { id }, data: { ...input, updated_by: by } });
    } catch (err) {
        if (is_unique_violation(err)) throw new DuplicateEnvironmentError();
        throw err;
    }
};

export const delete_environment = async (id: string) => {
    if ((await list_zones()).some((z) => z.environment_id === id)) throw new EnvironmentInUseError();
    if (demo_mode()) {
        const d = demo.get();
        d.environments = d.environments.filter((e) => e.id !== id);
        d.defaults = d.defaults.filter((r) => r.environment_id !== id);
    } else {
        await db().dnsEnvironment.delete({ where: { id } });
    }
};

// ---- Default records ------------------------------------------------------------------------------------

export const list_default_records = async (environment_id: string): Promise<DefaultRecordRow[]> => {
    if (demo_mode()) return demo.get().defaults.filter((r) => r.environment_id === environment_id);
    return (await db().dnsDefaultRecord.findMany({ where: { environment_id } })).map(json_fields);
};

export const get_default_record = async (id: string): Promise<DefaultRecordRow | null> => {
    if (!is_id(id, "dns_default_record")) return null;
    if (demo_mode()) return demo.get().defaults.find((r) => r.id === id) ?? null;
    const r = await db().dnsDefaultRecord.findUnique({ where: { id } });
    return r ? json_fields(r) : null;
};

export const create_default_record = async (environment_id: string, input: RecordInput, editable: boolean) => {
    const row = { id: new_id("dns_default_record"), environment_id, ...input, editable };
    if (demo_mode()) {
        const now = new Date();
        demo.get().defaults.push({ ...row, created_at: now, updated_at: now });
    } else {
        await db().dnsDefaultRecord.create({ data: row });
    }
    return row.id;
};

/** Saves a default; if it isn't editable, every zone's copy is brought in step with it. */
export const update_default_record = async (id: string, input: RecordInput, editable: boolean, by: string | null) => {
    if (demo_mode()) {
        const r = demo.get().defaults.find((r) => r.id === id);
        if (r) Object.assign(r, input, { editable, updated_at: new Date() });
    } else {
        await db().dnsDefaultRecord.update({ where: { id }, data: { ...input, editable } });
    }
    if (!editable) await sync_locked(id, input, by);
};

/** Deletes a default. Zone records made from it stay, unlinked (and so no longer locked). */
export const delete_default_record = async (id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.defaults = d.defaults.filter((r) => r.id !== id);
        for (const r of d.records) if (r.default_record_id === id) r.default_record_id = null;
        return;
    }
    await db().dnsDefaultRecord.delete({ where: { id } });
};

/** Copies of a locked default follow it: same name, type, TTL, data and comment (their metadata is their own). */
const sync_locked = async (default_id: string, input: RecordInput, by: string | null) => {
    const { metadata: _, ...content } = input;
    const records = demo_mode()
        ? demo.get().records.filter((r) => r.default_record_id === default_id)
        : (await db().dnsRecord.findMany({ where: { default_record_id: default_id } })).map(json_fields);
    for (const r of records) {
        if (JSON.stringify(pick_input({ ...r, metadata: null })) === JSON.stringify({ ...content, metadata: null })) continue;
        if (demo_mode()) Object.assign(r, content, { updated_at: new Date() });
        else await db().dnsRecord.update({ where: { id: r.id }, data: content });
        await touch(r.zone_id, by);
    }
};

/** Ids of zone records that are locked: made from a default that isn't editable. */
export const locked_record_ids = async (environment_id: string, records: DnsRecordRow[]) => {
    const locked = new Set((await list_default_records(environment_id)).filter((d) => !d.editable).map((d) => d.id));
    return new Set(records.filter((r) => r.default_record_id && locked.has(r.default_record_id)).map((r) => r.id));
};

/**
 * Gives a zone every default record of its environment it doesn't have yet. A record that's already there with
 * the same name, type and data is linked to the default instead of duplicated. Returns how many were added.
 */
export const apply_defaults = async (zone: ZoneRecord, by: string | null) => {
    const [defaults, records] = await Promise.all([list_default_records(zone.environment_id), list_records(zone.id)]);
    let added = 0;
    for (const d of defaults) {
        if (records.some((r) => r.default_record_id === d.id)) continue;
        const same = records.find((r) => !r.default_record_id && r.name === d.name && r.type === d.type && r.data === d.data);
        if (same) {
            if (demo_mode()) same.default_record_id = d.id;
            else await db().dnsRecord.update({ where: { id: same.id }, data: { default_record_id: d.id } });
            continue;
        }
        await create_record(zone.id, pick_input(d), by, d.id);
        added++;
    }
    return added;
};

// ---- Zones --------------------------------------------------------------------------------------------

export const list_zones = async (): Promise<(ZoneRecord & { record_count: number })[]> => {
    if (demo_mode()) {
        const d = demo.get();
        return d.zones.map((z) => ({ ...z, record_count: d.records.filter((r) => r.zone_id === z.id).length })).sort((a, b) => a.name.localeCompare(b.name));
    }
    const rows = await db().dnsZone.findMany({ include: { _count: { select: { records: true } } } });
    return rows.map(({ _count, ...z }) => ({ ...z, record_count: _count.records })).sort((a, b) => a.name.localeCompare(b.name));
};

export const get_zone = async (id: string): Promise<ZoneRecord | null> => {
    if (!is_id(id, "dns_zone")) return null;
    if (demo_mode()) return demo.get().zones.find((z) => z.id === id) ?? null;
    return db().dnsZone.findUnique({ where: { id } });
};

/** Creates a zone, with its environment's default records unless `with_defaults` is false. */
export const create_zone = async (input: ZoneInput, by: string | null, with_defaults = true): Promise<ZoneRecord> => {
    const now = new Date();
    const zone = { id: new_id("dns_zone"), ...input, serial: next_serial(0, now), updated_by: by };
    let created: ZoneRecord;
    if (demo_mode()) {
        const d = demo.get();
        if (d.zones.some((z) => z.name === input.name && z.environment_id === input.environment_id)) throw new DuplicateZoneError();
        created = { ...zone, created_at: now, updated_at: now };
        d.zones.push(created);
    } else {
        try {
            created = await db().dnsZone.create({ data: zone });
        } catch (err) {
            if (is_unique_violation(err)) throw new DuplicateZoneError();
            throw err;
        }
    }
    if (with_defaults) await apply_defaults(created, by);
    return (await get_zone(created.id))!;
};

/** Bumps the serial (the zone changed, or one of its records did). */
const touch = async (zone_id: string, by: string | null, fields: Partial<ZoneInput> = {}) => {
    if (demo_mode()) {
        const z = demo.get().zones.find((z) => z.id === zone_id);
        if (z) Object.assign(z, fields, { serial: next_serial(z.serial), updated_at: new Date(), updated_by: by });
        return;
    }
    await db().$transaction(async (tx) => {
        const z = await tx.dnsZone.findUnique({ where: { id: zone_id }, select: { serial: true } });
        if (z) await tx.dnsZone.update({ where: { id: zone_id }, data: { ...fields, serial: next_serial(z.serial), updated_by: by } });
    });
};

export const update_zone = async (id: string, input: ZoneInput, by: string | null) => {
    if (demo_mode() && demo.get().zones.some((z) => z.name === input.name && z.environment_id === input.environment_id && z.id !== id)) {
        throw new DuplicateZoneError();
    }
    try {
        await touch(id, by, input);
    } catch (err) {
        if (is_unique_violation(err)) throw new DuplicateZoneError();
        throw err;
    }
};

export const delete_zone = async (id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.zones = d.zones.filter((z) => z.id !== id);
        d.records = d.records.filter((r) => r.zone_id !== id);
        return;
    }
    await db().dnsZone.delete({ where: { id } });
};

// ---- Records ------------------------------------------------------------------------------------------

export const list_records = async (zone_id: string): Promise<DnsRecordRow[]> => {
    if (demo_mode()) return demo.get().records.filter((r) => r.zone_id === zone_id);
    return (await db().dnsRecord.findMany({ where: { zone_id } })).map(json_fields);
};

export const get_record = async (id: string): Promise<DnsRecordRow | null> => {
    if (!is_id(id, "dns_record")) return null;
    if (demo_mode()) return demo.get().records.find((r) => r.id === id) ?? null;
    const r = await db().dnsRecord.findUnique({ where: { id } });
    return r ? json_fields(r) : null;
};

export const create_record = async (zone_id: string, input: RecordInput, by: string | null, default_record_id: string | null = null) => {
    const id = new_id("dns_record");
    if (demo_mode()) {
        const now = new Date();
        demo.get().records.push({ id, zone_id, default_record_id, ...input, created_at: now, updated_at: now });
    } else {
        await db().dnsRecord.create({ data: { id, zone_id, default_record_id, ...input } });
    }
    await touch(zone_id, by);
    return id;
};

export const update_record = async (id: string, zone_id: string, input: RecordInput, by: string | null) => {
    if (demo_mode()) {
        const r = demo.get().records.find((r) => r.id === id);
        if (r) Object.assign(r, input, { updated_at: new Date() });
    } else {
        await db().dnsRecord.update({ where: { id }, data: input });
    }
    await touch(zone_id, by);
};

export const delete_record = async (id: string, zone_id: string, by: string | null) => {
    if (demo_mode()) demo.get().records = demo.get().records.filter((r) => r.id !== id);
    else await db().dnsRecord.deleteMany({ where: { id, zone_id } });
    await touch(zone_id, by);
};
