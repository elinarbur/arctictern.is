import { db, is_id, new_id } from "@arctictern/db";
import { compare_ips, contains, parse_cidr, parse_ip, type Cidr, type Ip } from "@/src/dcim/ip";
import { demo_mode } from "@/src/payments/store";

/**
 * DCIM data: prefixes, IP addresses and virtual machines. Postgres via Prisma, or (outside production with no
 * DATABASE_URL, same rule as payments) in-memory sample data that lasts until the server restarts.
 */

export type AddressStatus = "ACTIVE" | "RESERVED" | "DHCP" | "DEPRECATED";
export type VmStatus = "RUNNING" | "STOPPED" | "PLANNED" | "DECOMMISSIONED";

export type PrefixRecord = {
    id: string;
    prefix: string;
    description: string | null;
    vlan: number | null;
    gateway: string | null;
    created_at: Date;
};

export type AddressRecord = {
    id: string;
    address: string;
    prefix_id: string;
    status: AddressStatus;
    dns_name: string | null;
    description: string | null;
    mac_address: string | null;
    vm_id: string | null;
    created_at: Date;
};

export type VmRecord = {
    id: string;
    name: string;
    description: string | null;
    proxmox_vmid: string | null;
    proxmox_node: string | null;
    status: VmStatus;
    created_at: Date;
};

export type PrefixInput = Pick<PrefixRecord, "prefix" | "description" | "vlan" | "gateway">;
export type AddressInput = Pick<AddressRecord, "address" | "prefix_id" | "status" | "dns_name" | "description" | "mac_address" | "vm_id">;
export type VmInput = Pick<VmRecord, "name" | "description" | "proxmox_vmid" | "proxmox_node" | "status">;

/** Thrown when a prefix, address or VM name already exists. */
export class DuplicateError extends Error {}

const is_unique_violation = (err: unknown) => (err as { code?: string })?.code === "P2002";
const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
        return await fn();
    } catch (err) {
        if (is_unique_violation(err)) throw new DuplicateError();
        throw err;
    }
};

// ---- Sample data --------------------------------------------------------------------------------

const demo = (() => {
    let data: { prefixes: PrefixRecord[]; addresses: AddressRecord[]; vms: VmRecord[] } | null = null;

    const seed = () => {
        const now = Date.now();
        const at = (days: number) => new Date(now - days * 86400_000);
        const p = (prefix: string, description: string | null, vlan: number | null, gateway: string | null, days: number): PrefixRecord => ({
            id: new_id("ip_prefix"),
            prefix,
            description,
            vlan,
            gateway,
            created_at: at(days),
        });
        const prefixes = [
            p("10.20.0.0/16", "Innra net", null, null, 120),
            p("10.20.1.0/24", "Netþjónar", 20, "10.20.1.1", 120),
            p("10.20.2.0/24", "Stjórnnet (IPMI, Proxmox)", 30, "10.20.2.1", 110),
            p("198.51.100.0/28", "Opinber vistföng", 40, "198.51.100.1", 100),
            p("2001:db8:1000::/48", "IPv6 úthlutun", null, null, 120),
            p("2001:db8:1000:20::/64", "Netþjónar (IPv6)", 20, "2001:db8:1000:20::1", 120),
        ];

        const v = (name: string, vmid: string, node: string, status: VmStatus, description: string | null, days: number): VmRecord => ({
            id: new_id("virtual_machine"),
            name,
            description,
            proxmox_vmid: vmid,
            proxmox_node: node,
            status,
            created_at: at(days),
        });
        const vms = [
            v("web-01", "101", "pve-01", "RUNNING", "Vefþjónn fyrir arctictern.is", 90),
            v("db-01", "102", "pve-01", "RUNNING", "PostgreSQL", 90),
            v("mail-01", "110", "pve-02", "RUNNING", null, 60),
            v("monitor-01", "120", "pve-02", "STOPPED", "Grafana / Prometheus", 30),
            v("build-01", "130", "pve-03", "PLANNED", null, 2),
        ];

        const a = (address: string, prefix: PrefixRecord, vm: VmRecord | null, extra: Partial<AddressRecord> = {}): AddressRecord => ({
            id: new_id("ip_address"),
            address,
            prefix_id: prefix.id,
            status: "ACTIVE",
            dns_name: null,
            description: null,
            mac_address: null,
            vm_id: vm?.id ?? null,
            created_at: vm?.created_at ?? at(100),
            ...extra,
        });
        const [, servers, mgmt, public_, , servers6] = prefixes;
        const [web, dbvm, mail, monitor] = vms;
        const addresses = [
            a("10.20.1.1", servers, null, { description: "Gátt", status: "RESERVED" }),
            a("10.20.1.10", servers, web, { dns_name: "web-01.int.arctictern.is" }),
            a("10.20.1.11", servers, dbvm, { dns_name: "db-01.int.arctictern.is" }),
            a("10.20.1.12", servers, mail, { dns_name: "mail-01.int.arctictern.is" }),
            a("10.20.1.13", servers, monitor),
            a("10.20.1.100", servers, null, { status: "DHCP", description: "DHCP svæði byrjar" }),
            a("10.20.2.11", mgmt, null, { dns_name: "pve-01.mgmt.arctictern.is", description: "Proxmox pve-01" }),
            a("10.20.2.12", mgmt, null, { dns_name: "pve-02.mgmt.arctictern.is", description: "Proxmox pve-02" }),
            a("198.51.100.2", public_, web, { dns_name: "arctictern.is" }),
            a("198.51.100.3", public_, mail, { dns_name: "mail.arctictern.is" }),
            a("2001:db8:1000:20::10", servers6, web),
            a("2001:db8:1000:20:21a:2bff:fe3c:4d5e", servers6, mail, { mac_address: "00:1a:2b:3c:4d:5e" }),
        ];

        data = { prefixes, addresses, vms };
    };

    return {
        get: () => {
            if (!data) seed();
            return data!;
        },
    };
})();

// ---- Prefixes -------------------------------------------------------------------------------------

/** Prefixes with their parsed CIDR, sorted IPv4 first, then by network and prefix length. */
export const list_prefixes = async () => {
    const rows: PrefixRecord[] = demo_mode() ? [...demo.get().prefixes] : await db().prefix.findMany();
    return rows
        .map((p) => ({ ...p, cidr: parse_cidr(p.prefix)! }))
        .sort((a, b) => compare_ips({ family: a.cidr.family, value: a.cidr.network }, { family: b.cidr.family, value: b.cidr.network }) || a.cidr.length - b.cidr.length);
};

export const get_prefix = async (id: string): Promise<PrefixRecord | null> => {
    if (!is_id(id, "ip_prefix")) return null;
    if (demo_mode()) return demo.get().prefixes.find((p) => p.id === id) ?? null;
    return db().prefix.findUnique({ where: { id } });
};

export const create_prefix = async (input: PrefixInput): Promise<PrefixRecord> => {
    if (demo_mode()) {
        if (demo.get().prefixes.some((p) => p.prefix === input.prefix)) throw new DuplicateError();
        const row = { id: new_id("ip_prefix"), ...input, created_at: new Date() };
        demo.get().prefixes.push(row);
        return row;
    }
    return guard(() => db().prefix.create({ data: { id: new_id("ip_prefix"), ...input } }));
};

export const update_prefix = async (id: string, input: PrefixInput) => {
    if (demo_mode()) {
        const d = demo.get();
        if (d.prefixes.some((p) => p.prefix === input.prefix && p.id !== id)) throw new DuplicateError();
        Object.assign(d.prefixes.find((p) => p.id === id) ?? {}, input);
        return;
    }
    await guard(() => db().prefix.update({ where: { id }, data: input }));
};

/** Deletes the prefix and the addresses kept with it. */
export const delete_prefix = async (id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.prefixes = d.prefixes.filter((p) => p.id !== id);
        d.addresses = d.addresses.filter((a) => a.prefix_id !== id);
        return;
    }
    await db().prefix.delete({ where: { id } });
};

// ---- Addresses -------------------------------------------------------------------------------------

/** Addresses (optionally only those of one VM) with their parsed IP, sorted numerically. */
export const list_addresses = async (filter: { vm_id?: string } = {}) => {
    const rows: AddressRecord[] = demo_mode()
        ? demo.get().addresses.filter((a) => !filter.vm_id || a.vm_id === filter.vm_id)
        : await db().ipAddress.findMany({ where: filter.vm_id ? { vm_id: filter.vm_id } : undefined });
    return rows.map((a) => ({ ...a, ip: parse_ip(a.address)! })).sort((a, b) => compare_ips(a.ip, b.ip));
};

export const get_address = async (id: string): Promise<AddressRecord | null> => {
    if (!is_id(id, "ip_address")) return null;
    if (demo_mode()) return demo.get().addresses.find((a) => a.id === id) ?? null;
    return db().ipAddress.findUnique({ where: { id } });
};

export const create_address = async (input: AddressInput): Promise<AddressRecord> => {
    if (demo_mode()) {
        if (demo.get().addresses.some((a) => a.address === input.address)) throw new DuplicateError();
        const row = { id: new_id("ip_address"), ...input, created_at: new Date() };
        demo.get().addresses.push(row);
        return row;
    }
    return guard(() => db().ipAddress.create({ data: { id: new_id("ip_address"), ...input } }));
};

export const update_address = async (id: string, input: Partial<AddressInput>) => {
    if (demo_mode()) {
        const d = demo.get();
        if (input.address && d.addresses.some((a) => a.address === input.address && a.id !== id)) throw new DuplicateError();
        Object.assign(d.addresses.find((a) => a.id === id) ?? {}, input);
        return;
    }
    await guard(() => db().ipAddress.update({ where: { id }, data: input }));
};

export const delete_address = async (id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.addresses = d.addresses.filter((a) => a.id !== id);
        return;
    }
    await db().ipAddress.delete({ where: { id } });
};

// ---- Virtual machines --------------------------------------------------------------------------------

export const list_vms = async (): Promise<VmRecord[]> => {
    const rows: VmRecord[] = demo_mode() ? [...demo.get().vms] : await db().virtualMachine.findMany();
    return rows.sort((a, b) => a.name.localeCompare(b.name, "is", { numeric: true }));
};

export const get_vm = async (id: string): Promise<VmRecord | null> => {
    if (!is_id(id, "virtual_machine")) return null;
    if (demo_mode()) return demo.get().vms.find((v) => v.id === id) ?? null;
    return db().virtualMachine.findUnique({ where: { id } });
};

export const create_vm = async (input: VmInput): Promise<VmRecord> => {
    if (demo_mode()) {
        if (demo.get().vms.some((v) => v.name === input.name)) throw new DuplicateError();
        const row = { id: new_id("virtual_machine"), ...input, created_at: new Date() };
        demo.get().vms.push(row);
        return row;
    }
    return guard(() => db().virtualMachine.create({ data: { id: new_id("virtual_machine"), ...input } }));
};

export const update_vm = async (id: string, input: VmInput) => {
    if (demo_mode()) {
        const d = demo.get();
        if (d.vms.some((v) => v.name === input.name && v.id !== id)) throw new DuplicateError();
        Object.assign(d.vms.find((v) => v.id === id) ?? {}, input);
        return;
    }
    await guard(() => db().virtualMachine.update({ where: { id }, data: input }));
};

/** Deletes the VM; its addresses stay (unassigned), since they're still reserved in their prefixes. */
export const delete_vm = async (id: string) => {
    if (demo_mode()) {
        const d = demo.get();
        d.vms = d.vms.filter((v) => v.id !== id);
        for (const a of d.addresses) if (a.vm_id === id) a.vm_id = null;
        return;
    }
    await db().virtualMachine.delete({ where: { id } });
};

// ---- Helpers used by the UI --------------------------------------------------------------------------

/** The most specific prefix containing `ip`, if any. New addresses are kept with that one. */
export const most_specific_prefix = <P extends { cidr: Cidr }>(prefixes: P[], ip: Ip) =>
    prefixes.filter((p) => contains(p.cidr, ip)).sort((a, b) => b.cidr.length - a.cidr.length)[0] ?? null;
