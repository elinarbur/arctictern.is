import { contains, eui64, format_cidr, format_ip, is_subnet_of, next_free, normalize_mac, parse_cidr, parse_ip, usable_count, usable_range, type Cidr, type Ip } from "@/src/dcim/ip";
import {
    create_address,
    create_prefix,
    create_vm,
    delete_address,
    delete_prefix,
    delete_vm,
    DuplicateError,
    get_address,
    get_prefix,
    get_vm,
    list_addresses,
    list_prefixes,
    list_vms,
    most_specific_prefix,
    update_address,
    update_prefix,
    update_vm,
    type AddressStatus,
    type VmRecord,
    type VmStatus,
} from "@/src/dcim/store";
import { portal_component } from "@/src/portal/component";
import express, { NextFunction, Request, Response } from "express";

/** DCIM component of the staff portal, mounted at /bakvinnsla/dcim: IPAM (prefixes + addresses) and virtual machines. */

const component = portal_component(
    "dcim",
    "/dcim",
    [
        { key: "ipam", path: "" },
        { key: "vms", path: "/velar" },
    ],
    (t) => t.portal.dcim.nav,
);

const ADDRESS_STATUSES: AddressStatus[] = ["ACTIVE", "RESERVED", "DHCP", "DEPRECATED"];
const VM_STATUSES: VmStatus[] = ["RUNNING", "STOPPED", "PLANNED", "DECOMMISSIONED"];

const text = (req: Request, key: string, max = 200) => {
    const v = req.body?.[key];
    return typeof v === "string" ? v.trim().slice(0, max) : "";
};
const list = (req: Request, key: string) => {
    const v = req.body?.[key];
    return (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => String(x).trim().slice(0, 100));
};
const optional = (s: string) => (s ? s : null);

/** Wraps an async handler so errors reach Express. */
const h =
    (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) =>
        fn(req, res, next).catch(next);

// ---- View models ----------------------------------------------------------------------------------

/** Everything the IPAM pages need: prefixes with nesting depth and usage, and addresses with their VM. */
const load = async () => {
    const [prefixes, addresses, vms] = await Promise.all([list_prefixes(), list_addresses(), list_vms()]);
    const vm_by_id = new Map(vms.map((v) => [v.id, v]));

    const rows = prefixes.map((p) => {
        const inside = addresses.filter((a) => contains(p.cidr, a.ip));
        const usable = usable_count(p.cidr);
        // Percentages only make sense where the prefix is small enough to fill (IPv4, or tiny IPv6 prefixes).
        const percent = usable <= 65536n ? Math.min(100, Math.round((inside.length / Number(usable)) * 100)) : null;
        return {
            ...p,
            family: p.cidr.family,
            depth: prefixes.filter((q) => is_subnet_of(p.cidr, q.cidr)).length,
            used: inside.length,
            usable: usable <= 65536n ? Number(usable) : null,
            percent,
        };
    });

    return { prefixes: rows, addresses, vms, vm_by_id };
};

type Loaded = Awaited<ReturnType<typeof load>>;

/**
 * Values that "next free" must skip in a family: registered addresses, plus every prefix's gateway (a gateway
 * doesn't have to be registered as an address, but must never be handed out).
 */
const unavailable = (data: Loaded, family: 4 | 6) => [
    ...data.addresses.filter((a) => a.ip.family === family).map((a) => a.ip.value),
    ...data.prefixes.flatMap((p) => {
        const gw = p.gateway ? parse_ip(p.gateway) : null;
        return gw && gw.family === family ? [gw.value] : [];
    }),
];

/** Next free address per prefix, for the "next free" option and preview. */
const next_free_for = (data: Loaded, prefix: Loaded["prefixes"][number], also_taken: bigint[] = []) => {
    const ip = next_free(prefix.cidr, [...unavailable(data, prefix.cidr.family), ...also_taken]);
    return ip ? format_ip(ip) : null;
};

/** For /64s: the first four hextets ("2001:db8:1000:20"), which the browser uses to preview EUI-64 addresses. */
const net64 = (c: Cidr) =>
    c.family === 6 && c.length === 64
        ? Array.from({ length: 4 }, (_, i) => ((c.network >> BigInt((7 - i) * 16)) & 0xffffn).toString(16)).join(":")
        : null;

/** Options for the "from prefix" selects: family, next free address and /64 network of each prefix. */
const prefix_options = (data: Loaded) =>
    data.prefixes.map((p) => ({
        id: p.id,
        label: p.prefix + (p.description ? ` · ${p.description}` : ""),
        family: p.family,
        next: next_free_for(data, p),
        net64: net64(p.cidr),
    }));

// ---- Address allocation ---------------------------------------------------------------------------

type AllocError =
    | "required"
    | "address_invalid"
    | "address_outside"
    | "address_unusable"
    | "address_exists"
    | "mac_invalid"
    | "eui64_needs_64"
    | "prefix_full";

/**
 * Works out the address for one allocation: the next free one, one typed in, or EUI-64 from a MAC.
 * `taken` holds addresses already handed out in this same request, so two "next free" rows differ.
 */
const allocate = (
    data: Loaded,
    prefix: Loaded["prefixes"][number],
    mode: string,
    value: string,
    taken: bigint[],
): { ip: Ip; mac: string | null } | { error: AllocError } => {
    let ip: Ip | null;
    let mac: string | null = null;

    if (mode === "next") {
        ip = next_free(prefix.cidr, [...unavailable(data, prefix.cidr.family), ...taken]);
        if (!ip) return { error: "prefix_full" };
    } else if (mode === "eui64") {
        if (!value) return { error: "required" };
        mac = normalize_mac(value);
        if (!mac) return { error: "mac_invalid" };
        ip = eui64(prefix.cidr, mac);
        if (!ip) return { error: "eui64_needs_64" };
    } else {
        if (!value) return { error: "required" };
        ip = parse_ip(value);
        if (!ip) return { error: "address_invalid" };
        if (!contains(prefix.cidr, ip)) return { error: "address_outside" };
        const r = usable_range(prefix.cidr);
        if (ip.value < r.first || ip.value > r.last) return { error: "address_unusable" };
    }

    const exists = data.addresses.some((a) => a.ip.family === ip!.family && a.ip.value === ip!.value) || taken.includes(ip.value);
    return exists ? { error: "address_exists" } : { ip, mac };
};

/** Saves an allocated address with the most specific prefix containing it. */
const save_address = (
    data: Loaded,
    ip: Ip,
    fields: { status: AddressStatus; dns_name: string | null; description: string | null; mac_address: string | null; vm_id: string | null },
) => create_address({ address: format_ip(ip), prefix_id: most_specific_prefix(data.prefixes, ip)!.id, ...fields });

// ---- Routes: IPAM ---------------------------------------------------------------------------------

const router = express.Router();

router.get(
    "/",
    component("ipam"),
    h(async (req, res) => {
        const data = await load();
        res.render("portal/dcim/ipam", { prefixes: data.prefixes });
    }),
);

const prefix_form_errors = (res: Response, prefix_text: string, vlan_text: string, gateway_text: string, own_id?: string) => {
    const e = res.locals.t.portal.dcim.errors;
    const errors: Record<string, string> = {};
    const cidr = parse_cidr(prefix_text);
    if (!prefix_text) errors.prefix = e.required;
    else if (!cidr) errors.prefix = e.prefix_invalid;

    const vlan = vlan_text ? Number(vlan_text) : null;
    if (vlan_text && (!Number.isInteger(vlan) || vlan! < 1 || vlan! > 4094)) errors.vlan = e.vlan_invalid;

    const gateway = gateway_text ? parse_ip(gateway_text) : null;
    if (gateway_text && (!gateway || !cidr || !contains(cidr, gateway))) errors.gateway = e.gateway_outside;

    return {
        errors,
        input: cidr
            ? { prefix: format_cidr(cidr), vlan, gateway: gateway ? format_ip(gateway) : null }
            : null,
        own_id,
    };
};

router.get("/net/nytt", component("ipam"), (req, res) => res.render("portal/dcim/prefix-form", { values: {}, errors: {}, editing: null }));

router.post(
    "/net",
    component("ipam"),
    h(async (req, res) => {
        const values = { prefix: text(req, "prefix", 60), description: text(req, "description"), vlan: text(req, "vlan", 6), gateway: text(req, "gateway", 60) };
        const { errors, input } = prefix_form_errors(res, values.prefix, values.vlan, values.gateway);
        if (Object.keys(errors).length || !input) return res.render("portal/dcim/prefix-form", { values, errors, editing: null });

        try {
            const p = await create_prefix({ ...input, description: optional(values.description) });
            return res.redirect(303, res.locals.url(`${res.locals.component_base}/net/${p.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateError)) throw err;
            return res.render("portal/dcim/prefix-form", { values, errors: { prefix: res.locals.t.portal.dcim.errors.prefix_exists }, editing: null });
        }
    }),
);

/** Prefix page: its addresses (by containment, including those in child prefixes), children, and the add form. */
const render_prefix = async (req: Request, res: Response, id: string, form: { values?: Record<string, string>; errors?: Record<string, string> } = {}) => {
    const data = await load();
    const prefix = data.prefixes.find((p) => p.id === id);
    if (!prefix) return false;

    const children = data.prefixes.filter((p) => is_subnet_of(p.cidr, prefix.cidr) && p.depth === prefix.depth + 1);
    const parents = data.prefixes.filter((p) => is_subnet_of(prefix.cidr, p.cidr));
    const addresses = data.addresses
        .filter((a) => contains(prefix.cidr, a.ip))
        .map((a) => ({
            ...a,
            vm: a.vm_id ? data.vm_by_id.get(a.vm_id) ?? null : null,
            // Shown when the address is kept with a more specific child prefix.
            child: a.prefix_id !== prefix.id ? data.prefixes.find((p) => p.id === a.prefix_id) ?? null : null,
        }));

    res.render("portal/dcim/prefix", {
        prefix,
        children,
        parents,
        addresses,
        vms: data.vms,
        next: next_free_for(data, prefix),
        eui64_ok: prefix.cidr.family === 6 && prefix.cidr.length === 64,
        eui64_net: net64(prefix.cidr),
        statuses: ADDRESS_STATUSES,
        vm_statuses: VM_STATUSES,
        values: form.values ?? {},
        errors: form.errors ?? {},
    });
    return true;
};

router.get(
    "/net/:id",
    component("ipam"),
    h(async (req, res, next) => {
        if (!(await render_prefix(req, res, String(req.params.id)))) next();
    }),
);

router.get(
    "/net/:id/breyta",
    component("ipam"),
    h(async (req, res, next) => {
        const p = await get_prefix(String(req.params.id));
        if (!p) return next();
        res.render("portal/dcim/prefix-form", {
            values: { prefix: p.prefix, description: p.description ?? "", vlan: p.vlan?.toString() ?? "", gateway: p.gateway ?? "" },
            errors: {},
            editing: p,
        });
    }),
);

router.post(
    "/net/:id",
    component("ipam"),
    h(async (req, res, next) => {
        const p = await get_prefix(String(req.params.id));
        if (!p) return next();
        const values = { prefix: text(req, "prefix", 60), description: text(req, "description"), vlan: text(req, "vlan", 6), gateway: text(req, "gateway", 60) };
        const { errors, input } = prefix_form_errors(res, values.prefix, values.vlan, values.gateway, p.id);
        if (Object.keys(errors).length || !input) return res.render("portal/dcim/prefix-form", { values, errors, editing: p });

        try {
            await update_prefix(p.id, { ...input, description: optional(values.description) });
            return res.redirect(303, res.locals.url(`${res.locals.component_base}/net/${p.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateError)) throw err;
            return res.render("portal/dcim/prefix-form", { values, errors: { prefix: res.locals.t.portal.dcim.errors.prefix_exists }, editing: p });
        }
    }),
);

router.post(
    "/net/:id/eyda",
    component("ipam"),
    h(async (req, res, next) => {
        const p = await get_prefix(String(req.params.id));
        if (!p) return next();
        await delete_prefix(p.id);
        res.redirect(303, res.locals.url(res.locals.component_base));
    }),
);

/** Add an address to a prefix, optionally creating a VM for it on the spot. */
router.post(
    "/net/:id/vistfong",
    component("ipam"),
    h(async (req, res, next) => {
        const id = String(req.params.id);
        const data = await load();
        const prefix = data.prefixes.find((p) => p.id === id);
        if (!prefix) return next();

        const e = res.locals.t.portal.dcim.errors;
        const values = {
            mode: text(req, "mode", 10) || "manual",
            address: text(req, "address", 60),
            mac: text(req, "mac", 30),
            status: text(req, "status", 20),
            dns_name: text(req, "dns_name", 253),
            description: text(req, "description"),
            vm: text(req, "vm", 40),
            new_vm_name: text(req, "new_vm_name", 63),
            new_vm_vmid: text(req, "new_vm_vmid", 20),
            new_vm_node: text(req, "new_vm_node", 63),
        };
        const errors: Record<string, string> = {};

        const result = allocate(data, prefix, values.mode, values.mode === "eui64" ? values.mac : values.address, []);
        // The MAC field only exists on /64 prefixes; anywhere else show the error under the address instead.
        const eui64_field = values.mode === "eui64" && prefix.cidr.family === 6 && prefix.cidr.length === 64;
        if ("error" in result) errors[eui64_field ? "mac" : "address"] = e[result.error];
        // Show the field the error belongs to (the address field is only visible in "manual" mode).
        if ("error" in result && !eui64_field) values.mode = "manual";

        const status = ADDRESS_STATUSES.find((s) => s === values.status) ?? "ACTIVE";
        let vm_id: string | null = null;
        if (values.vm === "__new__") {
            if (!values.new_vm_name) errors.new_vm_name = e.required;
            else if (data.vms.some((v) => v.name === values.new_vm_name)) errors.new_vm_name = e.vm_exists;
        } else if (values.vm) {
            vm_id = data.vm_by_id.has(values.vm) ? values.vm : null;
        }

        if (Object.keys(errors).length || "error" in result) {
            return render_prefix(req, res, id, { values, errors });
        }

        if (values.vm === "__new__") {
            try {
                const vm = await create_vm({
                    name: values.new_vm_name,
                    description: null,
                    proxmox_vmid: optional(values.new_vm_vmid),
                    proxmox_node: optional(values.new_vm_node),
                    status: "RUNNING",
                });
                vm_id = vm.id;
            } catch (err) {
                if (!(err instanceof DuplicateError)) throw err;
                return render_prefix(req, res, id, { values, errors: { new_vm_name: e.vm_exists } });
            }
        }

        try {
            await save_address(data, result.ip, {
                status,
                dns_name: optional(values.dns_name),
                description: optional(values.description),
                mac_address: result.mac,
                vm_id,
            });
        } catch (err) {
            if (!(err instanceof DuplicateError)) throw err;
            return render_prefix(req, res, id, { values, errors: { address: e.address_exists } });
        }

        res.redirect(303, res.locals.url(`${res.locals.component_base}/net/${id}#vistfong`));
    }),
);

// ---- Routes: single addresses -----------------------------------------------------------------------

/** Where to go back to after editing an address: the page it was opened from, if it's one of ours. */
const back_to = (req: Request, res: Response, fallback: string) => {
    const v = typeof req.query.aftur === "string" ? req.query.aftur : text(req, "aftur", 300);
    return /^\/(en\/)?bakvinnsla\/dcim(\/|$)/.test(v) && !v.startsWith("//") ? v : res.locals.url(fallback);
};

router.get(
    "/vistfong/:id/breyta",
    component("ipam"),
    h(async (req, res, next) => {
        const a = await get_address(String(req.params.id));
        if (!a) return next();
        res.render("portal/dcim/address-form", {
            address: a,
            values: { status: a.status, dns_name: a.dns_name ?? "", description: a.description ?? "", vm: a.vm_id ?? "" },
            errors: {},
            vms: await list_vms(),
            statuses: ADDRESS_STATUSES,
            back: back_to(req, res, `${res.locals.component_base}/net/${a.prefix_id}`),
        });
    }),
);

router.post(
    "/vistfong/:id",
    component("ipam"),
    h(async (req, res, next) => {
        const a = await get_address(String(req.params.id));
        if (!a) return next();
        const vms = await list_vms();
        const status = ADDRESS_STATUSES.find((s) => s === text(req, "status", 20)) ?? a.status;
        const vm = text(req, "vm", 40);
        await update_address(a.id, {
            status,
            dns_name: optional(text(req, "dns_name", 253)),
            description: optional(text(req, "description")),
            vm_id: vms.some((v) => v.id === vm) ? vm : null,
        });
        res.redirect(303, back_to(req, res, `${res.locals.component_base}/net/${a.prefix_id}`));
    }),
);

router.post(
    "/vistfong/:id/eyda",
    component("ipam"),
    h(async (req, res, next) => {
        const a = await get_address(String(req.params.id));
        if (!a) return next();
        await delete_address(a.id);
        res.redirect(303, back_to(req, res, `${res.locals.component_base}/net/${a.prefix_id}`));
    }),
);

router.post(
    "/vistfong/:id/losa",
    component("vms"),
    h(async (req, res, next) => {
        const a = await get_address(String(req.params.id));
        if (!a) return next();
        await update_address(a.id, { vm_id: null });
        res.redirect(303, back_to(req, res, `${res.locals.component_base}/velar`));
    }),
);

// ---- Routes: virtual machines -------------------------------------------------------------------------

router.get(
    "/velar",
    component("vms"),
    h(async (req, res) => {
        const [vms, addresses] = await Promise.all([list_vms(), list_addresses()]);
        res.render("portal/dcim/vms", {
            vms: vms.map((v) => ({ ...v, addresses: addresses.filter((a) => a.vm_id === v.id) })),
        });
    }),
);

const vm_values = (req: Request) => ({
    name: text(req, "name", 63),
    description: text(req, "description"),
    proxmox_vmid: text(req, "proxmox_vmid", 20),
    proxmox_node: text(req, "proxmox_node", 63),
    status: text(req, "status", 20),
});

const vm_input = (v: ReturnType<typeof vm_values>) => ({
    name: v.name,
    description: optional(v.description),
    proxmox_vmid: optional(v.proxmox_vmid),
    proxmox_node: optional(v.proxmox_node),
    status: VM_STATUSES.find((s) => s === v.status) ?? "RUNNING",
});

type AllocRow = { prefix: string; mode: string; value: string; error?: string };

/** Reads the repeated alloc_* fields of the VM forms into rows; rows without a prefix are ignored. */
const alloc_rows = (req: Request): AllocRow[] => {
    const prefixes = list(req, "alloc_prefix");
    const modes = list(req, "alloc_mode");
    const values = list(req, "alloc_value");
    return prefixes.map((prefix, i) => ({ prefix, mode: modes[i] ?? "next", value: values[i] ?? "" })).filter((r) => r.prefix);
};

/** Resolves every allocation row, or annotates rows with their error. */
const resolve_rows = (res: Response, data: Loaded, rows: AllocRow[]) => {
    const e = res.locals.t.portal.dcim.errors;
    const taken: bigint[] = [];
    const resolved: { ip: Ip; mac: string | null }[] = [];
    for (const row of rows) {
        const prefix = data.prefixes.find((p) => p.id === row.prefix);
        if (!prefix) {
            row.error = e.required;
            continue;
        }
        const r = allocate(data, prefix, row.mode, row.value, taken);
        if ("error" in r) row.error = e[r.error];
        else {
            taken.push(r.ip.value);
            resolved.push(r);
        }
    }
    return { ok: rows.every((r) => !r.error), resolved };
};

const render_vm_form = async (res: Response, values: Record<string, string>, errors: Record<string, string>, rows: AllocRow[], editing: VmRecord | null) => {
    const data = await load();
    res.render("portal/dcim/vm-form", {
        values,
        errors,
        rows: rows.length || editing ? rows : [{ prefix: "", mode: "next", value: "" }],
        editing,
        prefix_options: prefix_options(data),
        statuses: VM_STATUSES,
    });
};

router.get("/velar/ny", component("vms"), h((req, res) => render_vm_form(res, { status: "RUNNING" }, {}, [], null)));

router.post(
    "/velar",
    component("vms"),
    h(async (req, res) => {
        const e = res.locals.t.portal.dcim.errors;
        const values = vm_values(req);
        const rows = alloc_rows(req);
        const data = await load();
        const errors: Record<string, string> = {};
        if (!values.name) errors.name = e.required;
        else if (data.vms.some((v) => v.name === values.name)) errors.name = e.vm_exists;

        const { ok, resolved } = resolve_rows(res, data, rows);
        if (Object.keys(errors).length || !ok) return render_vm_form(res, values, errors, rows, null);

        let vm: VmRecord;
        try {
            vm = await create_vm(vm_input(values));
        } catch (err) {
            if (!(err instanceof DuplicateError)) throw err;
            return render_vm_form(res, values, { name: e.vm_exists }, rows, null);
        }

        for (const r of resolved) {
            await save_address(data, r.ip, { status: "ACTIVE", dns_name: null, description: null, mac_address: r.mac, vm_id: vm.id });
        }
        res.redirect(303, res.locals.url(`${res.locals.component_base}/velar/${vm.id}`));
    }),
);

const render_vm = async (res: Response, vm: VmRecord, form: { rows?: AllocRow[] } = {}) => {
    const data = await load();
    res.render("portal/dcim/vm", {
        vm,
        addresses: data.addresses
            .filter((a) => a.vm_id === vm.id)
            .map((a) => ({ ...a, prefix: data.prefixes.find((p) => p.id === a.prefix_id) ?? null })),
        prefix_options: prefix_options(data),
        rows: form.rows ?? [{ prefix: "", mode: "next", value: "" }],
    });
};

router.get(
    "/velar/:id",
    component("vms"),
    h(async (req, res, next) => {
        const vm = await get_vm(String(req.params.id));
        if (!vm) return next();
        await render_vm(res, vm);
    }),
);

router.get(
    "/velar/:id/breyta",
    component("vms"),
    h(async (req, res, next) => {
        const vm = await get_vm(String(req.params.id));
        if (!vm) return next();
        const values = {
            name: vm.name,
            description: vm.description ?? "",
            proxmox_vmid: vm.proxmox_vmid ?? "",
            proxmox_node: vm.proxmox_node ?? "",
            status: vm.status,
        };
        await render_vm_form(res, values, {}, [], vm);
    }),
);

router.post(
    "/velar/:id",
    component("vms"),
    h(async (req, res, next) => {
        const vm = await get_vm(String(req.params.id));
        if (!vm) return next();
        const e = res.locals.t.portal.dcim.errors;
        const values = vm_values(req);
        if (!values.name) return render_vm_form(res, values, { name: e.required }, [], vm);

        try {
            await update_vm(vm.id, vm_input(values));
        } catch (err) {
            if (!(err instanceof DuplicateError)) throw err;
            return render_vm_form(res, values, { name: e.vm_exists }, [], vm);
        }
        res.redirect(303, res.locals.url(`${res.locals.component_base}/velar/${vm.id}`));
    }),
);

router.post(
    "/velar/:id/eyda",
    component("vms"),
    h(async (req, res, next) => {
        const vm = await get_vm(String(req.params.id));
        if (!vm) return next();
        await delete_vm(vm.id);
        res.redirect(303, res.locals.url(`${res.locals.component_base}/velar`));
    }),
);

/** Add one or more addresses to an existing VM. */
router.post(
    "/velar/:id/vistfong",
    component("vms"),
    h(async (req, res, next) => {
        const vm = await get_vm(String(req.params.id));
        if (!vm) return next();
        const rows = alloc_rows(req);
        const data = await load();
        const { ok, resolved } = resolve_rows(res, data, rows);
        if (!ok || !rows.length) return render_vm(res, vm, { rows: rows.length ? rows : undefined });

        for (const r of resolved) {
            await save_address(data, r.ip, { status: "ACTIVE", dns_name: null, description: null, mac_address: r.mac, vm_id: vm.id });
        }
        res.redirect(303, res.locals.url(`${res.locals.component_base}/velar/${vm.id}#vistfong`));
    }),
);

export const dcim_component = router;
