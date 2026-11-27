import { eui64_vendor } from "@/src/dcim/oui";
import { DNS_CONNECTORS, is_connector } from "@/src/dns/connectors";
import { fqdn, parse_fqdn, parse_owner, parse_zone_name } from "@/src/dns/names";
import { cidr_to_reverse_zone, ip_to_owner, is_reverse_zone, owner_to_ip, zone_network } from "@/src/dns/reverse";
import {
    apply_defaults,
    create_default_record,
    create_environment,
    create_record,
    create_zone,
    delete_default_record,
    delete_environment,
    delete_record,
    delete_zone,
    DuplicateEnvironmentError,
    DuplicateZoneError,
    EnvironmentInUseError,
    get_default_record,
    get_environment,
    get_record,
    get_zone,
    list_default_records,
    list_environments,
    list_records,
    list_zones,
    locked_record_ids,
    update_default_record,
    update_environment,
    update_record,
    update_zone,
    type DefaultRecordRow,
    effective_soa,
    SOA_KEYS,
    type DnsRecordRow,
    type EnvironmentRecord,
    type Soa,
    type SoaOverrides,
    type RecordInput,
    type ZoneInput,
    type ZoneRecord,
} from "@/src/dns/store";
import { build_rdata, CNAME_COMPANIONS, GROUPS, type_def, TYPES } from "@/src/dns/types";
import { render_zonefile, sort_records } from "@/src/dns/zonefile";
import { dcim_page } from "@/src/portal/dcim-nav";
import { checked, EMAIL, h, list, optional, query, text } from "@/src/portal/forms";
import express, { Request, Response } from "express";

/**
 * DNS in the DCIM component, mounted at /bakvinnsla/dcim/dns: environments (where zones are served, by which
 * connector, which record types they allow and which records every zone starts with), their zones and the zones'
 * records. Each zone renders as a zone file for the connector to apply.
 *
 * Record editors are fragments (?brot=1) loaded into expandable table rows; the same URLs without ?brot=1 give a
 * full page, which is also what a form with errors comes back as.
 */

const page = dcim_page("dns");
const router = express.Router();

const who = (res: Response): string | null => res.locals.staff?.name ?? null;
const MAX_TTL = 2147483647;
/** Every type that can be chosen at all (SOA is built from the zone). */
const CHOOSABLE = TYPES.filter((t) => t.generated !== "soa").map((t) => t.type);

router.use((req, res, next) => {
    res.locals.dns_base = `${res.locals.portal_root}/dcim/dns`;
    res.locals.fqdn = fqdn;
    next();
});

/** "" -> null, "300" -> 300; undefined if invalid. */
const parse_ttl = (s: string): number | null | undefined => {
    if (!s) return null;
    return /^\d{1,10}$/.test(s) && Number(s) <= MAX_TTL ? Number(s) : undefined;
};

const is_fragment = (req: Request) => query(req, "brot") === "1";

// ---- Record form (shared by zone records and environment defaults) ------------------------------------------

/** The type picker: grouped, with a short description; types the environment doesn't allow are left out. */
const type_options = (res: Response, disallowed: string[], current: string | null) => {
    const d = res.locals.t.portal.dns;
    return GROUPS.map((g) => ({
        label: d.groups[g],
        options: TYPES.filter((t) => t.group === g && (!disallowed.includes(t.type) || t.type === current)).map((t) => ({
            value: t.type,
            label: t.type,
            description: disallowed.includes(t.type) ? d.not_allowed : (d.type_desc[t.type] ?? ""),
            disabled: t.generated === "soa" || (disallowed.includes(t.type) && t.type !== current),
        })),
    })).filter((g) => g.options.length);
};

export type RecordValues = {
    name: string;
    type: string;
    ttl: string;
    comment: string;
    metadata: string;
    as_address: boolean;
    editable: boolean;
    fields: Record<string, string>;
};

const record_values = (r: RecordInput & { editable?: boolean }, zone_name: string | null, as_address: boolean): RecordValues => {
    const address = as_address && zone_name ? owner_to_ip(r.name, zone_name) : null;
    return {
        name: address ?? r.name,
        type: type_def(r.type)?.type ?? r.type,
        ttl: r.ttl === null ? "" : String(r.ttl),
        comment: r.comment ?? "",
        metadata: r.metadata ?? "",
        as_address: !!address,
        editable: r.editable ?? true,
        fields: r.fields,
    };
};

const empty_values = (type: string, as_address: boolean): RecordValues => ({
    name: "",
    type,
    ttl: "",
    comment: "",
    metadata: "",
    as_address,
    editable: true,
    fields: {},
});

/** Form field names are per type (f_MX_preference), since several types share field keys. */
const field_name = (type: string, key: string) => `f_${type}_${key}`;

/** Defaults are checked against a stand-in zone, since their names are relative to whichever zone gets them. */
const PLACEHOLDER_ZONE = "zone.invalid";

type Context = {
    /** The zone's name; null for environment defaults. */
    zone_name: string | null;
    disallowed: string[];
    /** Records already at the place this one goes (for CNAME and duplicate checks), without the one being edited. */
    others: RecordInput[];
    /** The type the record had before (allowed to stay even if no longer allowed). */
    current_type: string | null;
};

const read_record = (req: Request, res: Response, ctx: Context) => {
    const e = res.locals.t.portal.dns.errors;
    const type = text(req, "type", 20);
    const def = type_def(type);
    const fields: Record<string, string> = {};
    if (def?.fields) for (const f of def.fields) fields[f.key] = text(req, field_name(type, f.key), 8000);
    else fields.rdata = text(req, "rdata", 8000);

    const values: RecordValues = {
        name: text(req, "name", 255),
        type,
        ttl: text(req, "ttl", 12),
        comment: text(req, "comment", 500).replace(/[\r\n]+/g, " "),
        metadata: typeof req.body?.metadata === "string" ? req.body.metadata.slice(0, 20_000) : "",
        as_address: checked(req, "as_address"),
        editable: checked(req, "editable"),
        fields,
    };
    const errors: Record<string, string> = {};

    const zone = ctx.zone_name ?? PLACEHOLDER_ZONE;
    const reverse = ctx.zone_name !== null && is_reverse_zone(ctx.zone_name);
    const owner = reverse && values.as_address ? ip_to_owner(values.name, zone) : parse_owner(values.name, zone);
    if (!owner) errors.name = reverse && values.as_address ? e.address_outside : e.owner;
    const ttl = parse_ttl(values.ttl);
    if (ttl === undefined) errors.ttl = e.ttl;

    const built = def ? build_rdata(def.type, fields) : null;
    if (!def) errors.type = e.type;
    else if (ctx.disallowed.includes(def.type) && def.type !== ctx.current_type) errors.type = e.not_allowed;
    else if (built && !built.ok) for (const [k, code] of Object.entries(built.errors)) errors[k === "type" ? "type" : `field_${k}`] = e[code] ?? e.invalid;

    if (owner && built?.ok) {
        const here = ctx.others.filter((r) => r.name === owner);
        if (built.type === "CNAME" && owner === "@") errors.type = e.cname_apex;
        else if (built.type === "CNAME" && here.some((r) => !CNAME_COMPANIONS.has(r.type))) errors.name = e.cname_conflict;
        else if (!CNAME_COMPANIONS.has(built.type) && here.some((r) => r.type === "CNAME")) errors.name = e.cname_conflict;
        else if (here.some((r) => r.type === built.type && r.data === built.data)) errors.name = e.duplicate;
    }

    const input: RecordInput | null =
        owner && built?.ok && ttl !== undefined
            ? {
                  name: owner,
                  type: built.type,
                  ttl,
                  data: built.data,
                  fields: built.fields,
                  comment: optional(values.comment),
                  metadata: values.metadata.trim() ? values.metadata : null,
              }
            : null;
    return { values, errors, input };
};

type EditorTarget =
    | { kind: "zone"; zone: ZoneRecord; env: EnvironmentRecord | null; record: DnsRecordRow | null }
    | { kind: "default"; env: EnvironmentRecord; record: DefaultRecordRow | null };

/** Renders a record editor: as a fragment for an expandable row, or as a page (also used to show errors). */
const render_editor = (req: Request, res: Response, target: EditorTarget, values: RecordValues, errors: Record<string, string> = {}) => {
    const zone_name = target.kind === "zone" ? target.zone.name : null;
    const base =
        target.kind === "zone"
            ? `${res.locals.dns_base}/svaedi/${target.zone.id}/faersla`
            : `${res.locals.dns_base}/umhverfi/${target.env.id}/sjalfgefid`;
    const locals = {
        target_kind: target.kind,
        zone: target.kind === "zone" ? target.zone : null,
        env: target.env,
        editing: target.record,
        action: res.locals.url(target.record ? `${base}/${target.record.id}` : base),
        back:
            target.kind === "zone"
                ? res.locals.url(`${res.locals.dns_base}/svaedi/${target.zone.id}`) + (values.as_address ? "?vistfong=1" : "")
                : res.locals.url(`${res.locals.dns_base}/umhverfi/${target.env.id}`),
        uid: target.record?.id ?? "new",
        default_ttl: target.kind === "zone" ? effective_soa(target.zone, target.env ?? SOA_DEFAULTS).soa.default_ttl : null,
        values,
        errors,
        type_options: type_options(res, target.env?.disallowed_types ?? [], target.record?.type ?? null),
        types: TYPES,
        reverse: zone_name !== null && is_reverse_zone(zone_name),
        network: zone_name ? zone_network(zone_name) : null,
    };
    const status = Object.keys(errors).length ? 400 : 200;
    if (is_fragment(req)) return res.status(status).render("portal/dns/record-editor", locals);
    res.status(status).render("portal/dns/record-form", locals);
};

// ---- SOA settings (environments have them all; zones override some) -----------------------------------------

const SOA_NUMBERS = ["default_ttl", "refresh", "retry", "expire", "minimum"] as const;
const SOA_DEFAULTS: Soa = {
    primary_ns: "hidden-primary.arctictern.is.",
    contact: "hostmaster@arctictern.is",
    default_ttl: 3600,
    refresh: 14400,
    retry: 3600,
    expire: 1209600,
    minimum: 3600,
};

/** SOA values as form strings ("" for null, MNAME without its trailing dot). */
const soa_form_values = (soa: SoaOverrides) =>
    Object.fromEntries(SOA_KEYS.map((k) => [k, soa[k] === null ? "" : k === "primary_ns" ? String(soa[k]).replace(/\.$/, "") : String(soa[k])]));

/** Reads the SOA fields. For an environment every one is needed; for a zone an empty field means "the environment's". */
const read_soa = (req: Request, res: Response, required: boolean) => {
    const e = res.locals.t.portal.dns.errors;
    const values: Record<string, string> = Object.fromEntries(SOA_KEYS.map((k) => [k, text(req, k, 255)]));
    const errors: Record<string, string> = {};
    const soa = {} as Record<string, string | number | null>;

    if (!values.primary_ns) {
        if (required) errors.primary_ns = e.required;
        soa.primary_ns = null;
    } else {
        soa.primary_ns = parse_fqdn(values.primary_ns);
        if (!soa.primary_ns) errors.primary_ns = e.fqdn;
    }
    if (!values.contact) {
        if (required) errors.contact = e.required;
        soa.contact = null;
    } else if (!EMAIL.test(values.contact)) errors.contact = e.email;
    else soa.contact = values.contact.toLowerCase();
    for (const k of SOA_NUMBERS) {
        const n = parse_ttl(values[k]);
        if (n === undefined) errors[k] = e.ttl;
        else if (n === null && required) errors[k] = e.required;
        else soa[k] = n;
    }
    return { values, errors, soa: soa as SoaOverrides };
};

// ---- Overview ---------------------------------------------------------------------------------------------

router.get(
    "/",
    page,
    h(async (req, res) => {
        const [environments, zones] = await Promise.all([list_environments(), list_zones()]);
        res.render("portal/dns/index", {
            environments: environments.map((e) => ({ ...e, zones: zones.filter((z) => z.environment_id === e.id) })),
            connectors: DNS_CONNECTORS,
            zone_network,
        });
    }),
);

// ---- Environments -------------------------------------------------------------------------------------------

type EnvValues = { disallowed: string[]; [field: string]: string | string[] };

const render_environment = async (res: Response, editing: EnvironmentRecord | null, values: EnvValues, errors: Record<string, string> = {}) => {
    const defaults = editing ? sort_records(await list_default_records(editing.id)) : [];
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/dns/environment-form", {
        editing,
        values,
        errors,
        connectors: DNS_CONNECTORS,
        all_types: CHOOSABLE,
        defaults,
    });
};

const env_values = (e: EnvironmentRecord): EnvValues => ({
    name: e.name,
    description: e.description ?? "",
    connector: e.connector,
    disallowed: e.disallowed_types,
    ...soa_form_values(e),
});

const read_environment = (req: Request, res: Response) => {
    const e = res.locals.t.portal.dns.errors;
    const soa = read_soa(req, res, true);
    const name = text(req, "name", 100);
    const description = text(req, "description", 500);
    const connector = text(req, "connector", 40);
    const disallowed = CHOOSABLE.filter((t) => list(req, "disallowed", 20).includes(t));
    const values: EnvValues = { name, description, connector, disallowed, ...soa.values };
    const errors: Record<string, string> = { ...soa.errors };
    if (!name) errors.name = e.required;
    if (!is_connector(connector)) errors.connector = e.connector;
    return {
        values,
        errors,
        input: { name, description: optional(description), connector, disallowed_types: disallowed, ...(soa.soa as Soa) },
    };
};

router.get(
    "/umhverfi/nytt",
    page,
    h(async (req, res) => render_environment(res, null, { name: "", description: "", connector: "knot", disallowed: [], ...soa_form_values(SOA_DEFAULTS) })),
);

router.post(
    "/umhverfi",
    page,
    h(async (req, res) => {
        const { values, errors, input } = read_environment(req, res);
        if (Object.keys(errors).length) return render_environment(res, null, values, errors);
        try {
            const env = await create_environment(input, who(res));
            res.redirect(res.locals.url(`${res.locals.dns_base}/umhverfi/${env.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateEnvironmentError)) throw err;
            await render_environment(res, null, values, { name: res.locals.t.portal.dns.errors.environment_exists });
        }
    }),
);

router.get(
    "/umhverfi/:id",
    page,
    h(async (req, res, next) => {
        const env = await get_environment(req.params.id as string);
        if (!env) return next();
        await render_environment(res, env, env_values(env));
    }),
);

router.post(
    "/umhverfi/:id",
    page,
    h(async (req, res, next) => {
        const env = await get_environment(req.params.id as string);
        if (!env) return next();
        const { values, errors, input } = read_environment(req, res);
        if (Object.keys(errors).length) return render_environment(res, env, values, errors);
        try {
            await update_environment(env.id, input, who(res));
        } catch (err) {
            if (!(err instanceof DuplicateEnvironmentError)) throw err;
            return render_environment(res, env, values, { name: res.locals.t.portal.dns.errors.environment_exists });
        }
        res.redirect(res.locals.url(`${res.locals.dns_base}/umhverfi/${env.id}`));
    }),
);

router.post(
    "/umhverfi/:id/eyda",
    page,
    h(async (req, res, next) => {
        const env = await get_environment(req.params.id as string);
        if (!env) return next();
        try {
            await delete_environment(env.id);
        } catch (err) {
            if (!(err instanceof EnvironmentInUseError)) throw err;
            return render_environment(res, env, env_values(env), { form: res.locals.t.portal.dns.errors.environment_in_use });
        }
        res.redirect(res.locals.url(res.locals.dns_base));
    }),
);

// ---- Environment default records -----------------------------------------------------------------------------

const default_context = async (env: EnvironmentRecord, own: DefaultRecordRow | null): Promise<Context> => ({
    zone_name: null,
    disallowed: env.disallowed_types,
    others: (await list_default_records(env.id)).filter((r) => r.id !== own?.id),
    current_type: own?.type ?? null,
});

router.get(
    "/umhverfi/:id/sjalfgefid/ny",
    page,
    h(async (req, res, next) => {
        const env = await get_environment(req.params.id as string);
        if (!env) return next();
        render_editor(req, res, { kind: "default", env, record: null }, empty_values("NS", false));
    }),
);

router.post(
    "/umhverfi/:id/sjalfgefid",
    page,
    h(async (req, res, next) => {
        const env = await get_environment(req.params.id as string);
        if (!env) return next();
        const { values, errors, input } = read_record(req, res, await default_context(env, null));
        if (Object.keys(errors).length || !input) return render_editor(req, res, { kind: "default", env, record: null }, values, errors);
        await create_default_record(env.id, input, values.editable);
        res.redirect(res.locals.url(`${res.locals.dns_base}/umhverfi/${env.id}#sjalfgefid`));
    }),
);

const load_default = async (req: Request) => {
    const env = await get_environment(req.params.id as string);
    const record = await get_default_record(req.params.did as string);
    return env && record && record.environment_id === env.id ? { env, record } : null;
};

router.get(
    "/umhverfi/:id/sjalfgefid/:did",
    page,
    h(async (req, res, next) => {
        const found = await load_default(req);
        if (!found) return next();
        render_editor(req, res, { kind: "default", ...found }, record_values(found.record, null, false));
    }),
);

router.post(
    "/umhverfi/:id/sjalfgefid/:did",
    page,
    h(async (req, res, next) => {
        const found = await load_default(req);
        if (!found) return next();
        const { values, errors, input } = read_record(req, res, await default_context(found.env, found.record));
        if (Object.keys(errors).length || !input) return render_editor(req, res, { kind: "default", ...found }, values, errors);
        await update_default_record(found.record.id, input, values.editable, who(res));
        res.redirect(res.locals.url(`${res.locals.dns_base}/umhverfi/${found.env.id}#sjalfgefid`));
    }),
);

router.post(
    "/umhverfi/:id/sjalfgefid/:did/eyda",
    h(async (req, res, next) => {
        const found = await load_default(req);
        if (!found) return next();
        await delete_default_record(found.record.id);
        res.redirect(res.locals.url(`${res.locals.dns_base}/umhverfi/${found.env.id}#sjalfgefid`));
    }),
);

// ---- Zones --------------------------------------------------------------------------------------------------

const zone_values = (z: ZoneRecord) => ({
    environment_id: z.environment_id,
    name: z.name,
    description: z.description ?? "",
    with_defaults: "1",
    ...soa_form_values(z),
});

const render_zone_form = async (res: Response, editing: ZoneRecord | null, values: Record<string, string>, errors: Record<string, string> = {}) => {
    const environments = await list_environments();
    // Placeholders show what an empty SOA field means: the chosen environment's value.
    const env = environments.find((e) => e.id === values.environment_id) ?? environments[0] ?? null;
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/dns/zone-form", {
        editing,
        values,
        errors,
        environments,
        inherited: env ? soa_form_values(env) : {},
        soa_open: SOA_KEYS.some((k) => values[k] || errors[k]),
    });
};

const read_zone = async (req: Request, res: Response) => {
    const e = res.locals.t.portal.dns.errors;
    const soa = read_soa(req, res, false);
    const values: Record<string, string> = {
        environment_id: text(req, "environment_id", 40),
        name: text(req, "name", 255),
        description: text(req, "description", 500),
        with_defaults: checked(req, "with_defaults") ? "1" : "",
        ...soa.values,
    };
    const errors: Record<string, string> = { ...soa.errors };

    const env = await get_environment(values.environment_id);
    if (!env) errors.environment_id = e.environment_required;
    // A network prefix ("10.20.1.0/24", "2001:db8::/48") means its reverse zone.
    const reverse = cidr_to_reverse_zone(values.name);
    const name = reverse && "zone" in reverse ? reverse.zone : parse_zone_name(values.name);
    if (reverse && "error" in reverse) errors.name = e.prefix_boundary;
    else if (!name) errors.name = values.name ? e.zone_name : e.required;
    else if (reverse) values.name = name;

    // An environment created before SOA defaults existed may not have them yet: the zone must then set its own.
    if (env && !errors.primary_ns && !soa.soa.primary_ns && !env.primary_ns) errors.primary_ns = e.environment_soa_missing;
    if (env && !errors.contact && !soa.soa.contact && !env.contact) errors.contact = e.environment_soa_missing;

    const input: ZoneInput = { environment_id: env?.id ?? "", name: name ?? "", description: optional(values.description), ...soa.soa };
    return { values, errors, input, with_defaults: !!values.with_defaults };
};

router.get(
    "/svaedi/nytt",
    page,
    h(async (req, res) => {
        const envs = await list_environments();
        const env = envs.find((e) => e.id === query(req, "umhverfi")) ?? envs[0];
        await render_zone_form(res, null, { environment_id: env?.id ?? "", with_defaults: "1" });
    }),
);

router.post(
    "/svaedi",
    page,
    h(async (req, res) => {
        const { values, errors, input, with_defaults } = await read_zone(req, res);
        if (Object.keys(errors).length) return render_zone_form(res, null, values, errors);
        try {
            const zone = await create_zone(input, who(res), with_defaults);
            res.redirect(res.locals.url(`${res.locals.dns_base}/svaedi/${zone.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateZoneError)) throw err;
            await render_zone_form(res, null, values, { name: res.locals.t.portal.dns.errors.zone_exists });
        }
    }),
);

/** EUI-64 vendor details for a record: from its address (AAAA), or its name (PTR in an ip6.arpa zone). */
const vendor_of = (r: DnsRecordRow, zone: ZoneRecord) => {
    if (r.type === "AAAA") return eui64_vendor(r.data);
    if (r.type === "PTR" && zone.name.endsWith(".ip6.arpa")) {
        const address = owner_to_ip(r.name, zone.name);
        return address ? eui64_vendor(address) : null;
    }
    return null;
};

/** The zone page: its settings, records (optionally with reverse names as addresses) and zone file. */
router.get(
    "/svaedi/:id",
    page,
    h(async (req, res, next) => {
        const zone = await get_zone(req.params.id as string);
        if (!zone) return next();
        const [records, env, defaults] = await Promise.all([list_records(zone.id), get_environment(zone.environment_id), list_default_records(zone.environment_id)]);
        const { soa, inherited } = effective_soa(zone, env ?? SOA_DEFAULTS);
        const locked = await locked_record_ids(zone.environment_id, records);
        const reverse = is_reverse_zone(zone.name);
        const as_addresses = reverse && query(req, "vistfong") === "1";
        res.render("portal/dns/zone", {
            zone,
            env,
            reverse,
            as_addresses,
            network: reverse ? zone_network(zone.name) : null,
            records: sort_records(records).map((r) => ({
                ...r,
                address: as_addresses ? owner_to_ip(r.name, zone.name) : null,
                locked: locked.has(r.id),
                from_default: !!r.default_record_id,
                vendor: vendor_of(r, zone),
            })),
            missing_defaults: defaults.filter((d) => !records.some((r) => r.default_record_id === d.id)).length,
            has_apex_ns: records.some((r) => r.name === "@" && r.type === "NS"),
            soa,
            inherited,
            zonefile: render_zonefile(zone, soa, records),
        });
    }),
);

router.get(
    "/svaedi/:id/zone",
    h(async (req, res, next) => {
        const zone = await get_zone(req.params.id as string);
        if (!zone) return next();
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${zone.name}.zone"`);
        const env = await get_environment(zone.environment_id);
        res.send(render_zonefile(zone, effective_soa(zone, env ?? SOA_DEFAULTS).soa, await list_records(zone.id)));
    }),
);

router.post(
    "/svaedi/:id/sjalfgefid",
    h(async (req, res, next) => {
        const zone = await get_zone(req.params.id as string);
        if (!zone) return next();
        await apply_defaults(zone, who(res));
        res.redirect(res.locals.url(`${res.locals.dns_base}/svaedi/${zone.id}`));
    }),
);

router.get(
    "/svaedi/:id/breyta",
    page,
    h(async (req, res, next) => {
        const zone = await get_zone(req.params.id as string);
        if (!zone) return next();
        await render_zone_form(res, zone, zone_values(zone));
    }),
);

router.post(
    "/svaedi/:id",
    page,
    h(async (req, res, next) => {
        const zone = await get_zone(req.params.id as string);
        if (!zone) return next();
        const { values, errors, input } = await read_zone(req, res);
        if (Object.keys(errors).length) return render_zone_form(res, zone, values, errors);
        try {
            await update_zone(zone.id, input, who(res));
            res.redirect(res.locals.url(`${res.locals.dns_base}/svaedi/${zone.id}`));
        } catch (err) {
            if (!(err instanceof DuplicateZoneError)) throw err;
            await render_zone_form(res, zone, values, { name: res.locals.t.portal.dns.errors.zone_exists });
        }
    }),
);

router.post(
    "/svaedi/:id/eyda",
    h(async (req, res) => {
        await delete_zone(req.params.id as string);
        res.redirect(res.locals.url(res.locals.dns_base));
    }),
);

// ---- Zone records ---------------------------------------------------------------------------------------------

const zone_context = async (zone: ZoneRecord, env: EnvironmentRecord | null, own: DnsRecordRow | null): Promise<Context> => ({
    zone_name: zone.name,
    disallowed: env?.disallowed_types ?? [],
    others: (await list_records(zone.id)).filter((r) => r.id !== own?.id),
    current_type: own?.type ?? null,
});

/** Back to the zone page, keeping "names as addresses" on if it was. */
const zone_url = (res: Response, zone: ZoneRecord, as_address: boolean) =>
    res.locals.url(`${res.locals.dns_base}/svaedi/${zone.id}`) + (as_address ? "?vistfong=1" : "");

const load_zone = async (req: Request) => {
    const zone = await get_zone(req.params.id as string);
    return zone ? { zone, env: await get_environment(zone.environment_id) } : null;
};

/** The record, unless it's locked (made from a default that isn't editable): those can't be changed in a zone. */
const load_record = async (req: Request) => {
    const z = await load_zone(req);
    const record = z ? await get_record(req.params.rid as string) : null;
    if (!z || !record || record.zone_id !== z.zone.id) return null;
    const locked = (await locked_record_ids(z.zone.environment_id, [record])).has(record.id);
    return { ...z, record, locked };
};

router.get(
    "/svaedi/:id/faersla/ny",
    page,
    h(async (req, res, next) => {
        const z = await load_zone(req);
        if (!z) return next();
        const reverse = is_reverse_zone(z.zone.name);
        const allowed = (t: string) => !z.env?.disallowed_types.includes(t);
        const wanted = type_def(query(req, "tegund"))?.type;
        const type = wanted && allowed(wanted) ? wanted : [reverse ? "PTR" : "A", ...CHOOSABLE].find(allowed) ?? "A";
        render_editor(req, res, { kind: "zone", ...z, record: null }, empty_values(type, reverse && query(req, "vistfong") === "1"));
    }),
);

router.post(
    "/svaedi/:id/faersla",
    page,
    h(async (req, res, next) => {
        const z = await load_zone(req);
        if (!z) return next();
        const { values, errors, input } = read_record(req, res, await zone_context(z.zone, z.env, null));
        if (Object.keys(errors).length || !input) return render_editor(req, res, { kind: "zone", ...z, record: null }, values, errors);
        await create_record(z.zone.id, input, who(res));
        res.redirect(zone_url(res, z.zone, values.as_address));
    }),
);

router.get(
    "/svaedi/:id/faersla/:rid",
    page,
    h(async (req, res, next) => {
        const found = await load_record(req);
        if (!found) return next();
        if (found.locked) return res.redirect(zone_url(res, found.zone, false));
        render_editor(req, res, { kind: "zone", ...found }, record_values(found.record, found.zone.name, query(req, "vistfong") === "1"));
    }),
);

router.post(
    "/svaedi/:id/faersla/:rid",
    page,
    h(async (req, res, next) => {
        const found = await load_record(req);
        if (!found) return next();
        if (found.locked) return res.status(403).send("Locked");
        const { values, errors, input } = read_record(req, res, await zone_context(found.zone, found.env, found.record));
        if (Object.keys(errors).length || !input) return render_editor(req, res, { kind: "zone", ...found }, values, errors);
        await update_record(found.record.id, found.zone.id, input, who(res));
        res.redirect(zone_url(res, found.zone, values.as_address));
    }),
);

router.post(
    "/svaedi/:id/faersla/:rid/eyda",
    h(async (req, res, next) => {
        const found = await load_record(req);
        if (!found) return next();
        if (found.locked) return res.status(403).send("Locked");
        await delete_record(found.record.id, found.zone.id, who(res));
        res.redirect(zone_url(res, found.zone, text(req, "vistfong", 1) === "1"));
    }),
);

export const dns_router = router;
