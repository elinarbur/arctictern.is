import {
    api_audience,
    attach_certificate,
    checkCsr,
    create_external_authority,
    create_self_signed_authority,
    credential_token,
    issue_attribute_certificate,
    issue_client_certificate,
    RENEWAL_OVERLAP_MS,
    renewal_opens,
} from "@/src/api/issue";
import {
    can_issue,
    get_authority,
    get_credential,
    is_revoked,
    list_authorities,
    list_credentials,
    renewal_of,
    revoke_credential,
    set_default_authority,
    set_renewal,
    update_authority,
    type AuthorityRow,
    type CredentialRow,
} from "@/src/api/store";
import { ac_item, ders, pick, x509_path, type ViewerItem } from "@/src/api/viewer";
import { dnEscape, KEY_TYPES, normalizeDn, pemBlocks, type KeyType } from "@arctictern/x509";
import { checked, h, optional, query, text } from "@/src/portal/forms";
import { settings_page } from "@/src/portal/settings-nav";
import { secrets_available } from "@/src/settings/secrets";
import express, { Request, Response } from "express";

/**
 * API keys in Bakvinnsla, at /bakvinnsla/stillingar/api: the CAs that sign them (/vottun), client certificates
 * (generated key, or a CSR) and attribute certificates (bearer tokens), who has which, and revoking them.
 * A generated private key is shown once, right after issuing, and never stored; bearer tokens are kept encrypted
 * so they can be looked at and downloaded again. See src/api/.
 */

const page = settings_page("api");
const router = express.Router();

const who = (res: Response): string | null => res.locals.staff?.name ?? null;
const TOKEN = /^[A-Za-z0-9:._/-]{1,100}$/;
const ORG = "Arctic Tern ehf.";

router.use((req, res, next) => {
    res.locals.api_base = `${res.locals.portal_root}/stillingar/api`;
    res.locals.api_audience = api_audience();
    res.locals.public_api = `${res.locals.public_url}/api`;
    next();
});

/** active, renewed (replaced, still working for the overlap), revoked or expired. */
export const credential_status = (c: CredentialRow, now = new Date()) =>
    is_revoked(c, now) ? "revoked" : now > c.not_after ? "expired" : c.revoked_at ? "renewed" : "active";

export const authority_status = (a: AuthorityRow, now = new Date()) =>
    !a.certificate ? "pending" : a.not_after && a.not_after <= now ? "expired" : a.active ? "active" : "inactive";

/** "dns:read, dns:write" / newlines / spaces -> ["dns:read", "dns:write"]; null if any isn't a valid token. */
const tokens = (s: string) => {
    const list = [...new Set(s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
    return list.length <= 20 && list.every((x) => TOKEN.test(x)) ? list : null;
};

type Values = Record<string, string | boolean>;
type Errors = Record<string, string>;

// ---- Distinguished names, as fields ----------------------------------------------------------------

const DN_FIELDS = ["cn", "ou", "o", "l", "st", "c"] as const;

const dn_values = (req: Request): Values => Object.fromEntries(DN_FIELDS.map((k) => [`dn_${k}`, text(req, `dn_${k}`, 200)]));

/** The DN the fields make ("CN=…, OU=…, O=…, L=…, ST=…, C=…"), normalised; errors go in `errors`. */
const dn_of = (values: Values, errors: Errors, e: Record<string, string>): string | null => {
    const c = (values.dn_c as string).toUpperCase();
    values.dn_c = c;
    if (c && !/^[A-Z]{2}$/.test(c)) errors.dn_c = e.country;
    const dn = DN_FIELDS.filter((k) => values[`dn_${k}`])
        .map((k) => `${k.toUpperCase()}=${dnEscape(values[`dn_${k}`] as string)}`)
        .join(", ");
    const normal = dn ? normalizeDn(dn) : null;
    if (!normal && !errors.dn_c) errors.dn = e.dn;
    return normal;
};

// ---- Lists ------------------------------------------------------------------------------------------

router.get(
    "/",
    page,
    h(async (req, res) => {
        const [credentials, authorities] = await Promise.all([list_credentials(), list_authorities()]);
        const show_revoked = query(req, "afturkalladir") === "1";
        const count = new Map<string, number>();
        for (const c of credentials) if (!is_revoked(c)) count.set(c.authority_id, (count.get(c.authority_id) ?? 0) + 1);
        res.render("portal/api/index", {
            credentials: credentials.filter((c) => show_revoked || !is_revoked(c)).map((c) => ({ ...c, status: credential_status(c) })),
            show_revoked,
            revoked_count: credentials.filter((c) => is_revoked(c)).length,
            authorities: authorities.map((a) => ({ ...a, status: authority_status(a), keys: count.get(a.id) ?? 0 })),
            authority_names: Object.fromEntries(authorities.map((a) => [a.id, a.name])),
            secrets_ok: secrets_available(),
        });
    }),
);

const pem_download = (res: Response, filename: string, body: string) => {
    res.setHeader("Content-Type", "application/x-pem-file");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(body);
};

/** Every CA certificate in one bundle: what a TLS proxy should trust for client certificates. */
router.get(
    "/ca.pem",
    h(async (req, res, next) => {
        const certs = (await list_authorities()).filter((a) => a.certificate && a.active);
        if (!certs.length) return next();
        pem_download(res, "arctictern-api-ca.pem", certs.map((a) => a.certificate).join(""));
    }),
);

// ---- CAs --------------------------------------------------------------------------------------------

const ca_base = (res: Response) => `${res.locals.api_base}/vottun`;

const render_ca_form = (res: Response, values: Values, errors: Errors = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/api/ca-new", { values, errors, key_types: KEY_TYPES, secrets_ok: secrets_available() });

router.get(
    "/vottun/ny",
    page,
    h(async (req, res) => {
        const none = !(await list_authorities()).some((a) => can_issue(a));
        render_ca_form(res, { kind: "SELF_SIGNED", dn_cn: "Arctic Tern API CA", dn_o: ORG, dn_c: "IS", key_type: "ec-p256", days: "3650", make_default: none });
    }),
);

router.post(
    "/vottun",
    page,
    h(async (req, res) => {
        const e = res.locals.t.portal.api_keys.errors;
        const values: Values = {
            kind: text(req, "kind", 20) === "EXTERNAL" ? "EXTERNAL" : "SELF_SIGNED",
            ...dn_values(req),
            key_type: text(req, "key_type", 20),
            days: text(req, "days", 5),
            make_default: checked(req, "make_default"),
        };
        const errors: Errors = {};
        if (!values.dn_cn) errors.dn_cn = e.required;
        const name = dn_of(values, errors, e);
        const key_type = (KEY_TYPES as readonly string[]).includes(values.key_type as string) ? (values.key_type as KeyType) : "ec-p256";
        const days = Number(values.days);
        if (values.kind === "SELF_SIGNED" && (!/^\d+$/.test(values.days as string) || days < 1 || days > 7300)) errors.days = e.ca_days;
        if (!secrets_available()) errors.form = e.no_key;
        if (Object.keys(errors).length) return render_ca_form(res, values, errors);

        const ca =
            values.kind === "EXTERNAL"
                ? await create_external_authority({ name: name!, key_type, make_default: values.make_default as boolean })
                : await create_self_signed_authority({ name: name!, key_type, days, make_default: values.make_default as boolean });
        res.redirect(303, res.locals.url(`${ca_base(res)}/${ca.id}`));
    }),
);

const ca_downloads = (a: AuthorityRow, base: string) => [`${base}/${a.id}/ca.pem`, ...ders(a.chain).map(() => `${base}/${a.id}/chain.pem`)];

const render_ca = async (req: Request, res: Response, a: AuthorityRow, attach: { error?: string; value?: string } = {}) => {
    const items: ViewerItem[] = a.certificate ? x509_path([...pemBlocks(a.certificate), ...ders(a.chain)], ca_downloads(a, ca_base(res))) : [];
    const keys = (await list_credentials()).filter((c) => c.authority_id === a.id && !is_revoked(c)).length;
    res.status(attach.error ? 400 : 200).render("portal/api/ca", {
        authority: { ...a, status: authority_status(a), can_issue: can_issue(a) },
        keys,
        items,
        selected: pick(items, req.query.skilriki),
        here: `${ca_base(res)}/${a.id}`,
        attach,
    });
};

router.get(
    "/vottun/:id",
    page,
    h(async (req, res, next) => {
        const a = await get_authority(req.params.id as string);
        if (!a) return next();
        await render_ca(req, res, a);
    }),
);

router.post(
    "/vottun/:id/skilriki",
    page,
    h(async (req, res, next) => {
        const a = await get_authority(req.params.id as string);
        if (!a || a.kind !== "EXTERNAL" || a.certificate) return next();
        const bundle = text(req, "certificate", 100_000);
        const result = await attach_certificate(a, bundle).catch(() => ({ ok: false as const, error: "no_certificate" as const }));
        if (!result.ok) return render_ca(req, res, a, { error: res.locals.t.portal.api_keys.errors.attach[result.error], value: bundle });
        res.redirect(303, res.locals.url(`${ca_base(res)}/${a.id}`));
    }),
);

router.post(
    "/vottun/:id/sjalfgefin",
    h(async (req, res, next) => {
        const a = await get_authority(req.params.id as string);
        if (!a) return next();
        if (can_issue(a)) await set_default_authority(a.id);
        res.redirect(303, res.locals.url(`${ca_base(res)}/${a.id}`));
    }),
);

/** Switches issuing with a CA on or off. Keys it has already issued keep working (revoke those one by one). */
router.post(
    "/vottun/:id/virkni",
    h(async (req, res, next) => {
        const a = await get_authority(req.params.id as string);
        if (!a) return next();
        if (!a.is_default || !a.active) await update_authority(a.id, { active: !a.active });
        res.redirect(303, res.locals.url(`${ca_base(res)}/${a.id}`));
    }),
);

for (const file of ["ca", "chain", "csr"] as const) {
    router.get(
        `/vottun/:id/${file}.pem`,
        h(async (req, res, next) => {
            const a = await get_authority(req.params.id as string);
            const body = a && { ca: a.certificate, chain: a.chain, csr: a.csr }[file];
            if (!a || !body) return next();
            const cn = (/CN=([^,]+)/.exec(a.name)?.[1] ?? "api-ca").replace(/[^A-Za-z0-9._-]+/g, "-").toLowerCase();
            pem_download(res, `${cn}${file === "ca" ? "" : `-${file}`}.pem`, body);
        }),
    );
}

// ---- Issuing ----------------------------------------------------------------------------------------

const DEFAULTS = (): Values => ({
    kind: "CLIENT_CERTIFICATE",
    key_source: "generate",
    key_type: "ec-p256",
    audience: api_audience(),
    days: "365",
    allow_mtls: true,
    allow_signed: true,
    allow_renew: false,
    renew_days: "14",
    dn_o: ORG,
    dn_c: "IS",
});

const render_form = async (res: Response, values: Values, errors: Errors = {}) => {
    const all = await list_authorities();
    const issuers = all.filter((a) => can_issue(a));
    if (!values.authority_id) values.authority_id = (issuers.find((a) => a.is_default) ?? issuers[0])?.id ?? "";
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/api/new", {
        values,
        errors,
        key_types: KEY_TYPES,
        secrets_ok: secrets_available(),
        issuers,
        no_authorities: !all.length,
    });
};

router.get("/nyr", page, h(async (req, res) => render_form(res, DEFAULTS())));

router.post(
    "/",
    page,
    h(async (req: Request, res: Response) => {
        const e = res.locals.t.portal.api_keys.errors;
        const values: Values = {
            name: text(req, "name", 100),
            description: text(req, "description", 500),
            kind: text(req, "kind", 30) === "ATTRIBUTE_CERTIFICATE" ? "ATTRIBUTE_CERTIFICATE" : "CLIENT_CERTIFICATE",
            authority_id: text(req, "authority_id", 60),
            ...dn_values(req),
            roles: text(req, "roles", 2000),
            groups: text(req, "groups", 2000),
            audience: text(req, "audience", 1000),
            days: text(req, "days", 5),
            key_source: (["csr", "browser"] as const).find((k) => k === text(req, "key_source", 10)) ?? "generate",
            key_type: text(req, "key_type", 20),
            csr: text(req, "csr", 20_000),
            allow_mtls: checked(req, "allow_mtls"),
            allow_signed: checked(req, "allow_signed"),
            allow_renew: checked(req, "allow_renew"),
            renew_days: text(req, "renew_days", 4),
        };
        // Made in the browser (static/js/csr.js): the key stays there, only its CSR comes here.
        const browser_csr = text(req, "browser_csr", 20_000);
        const ref = text(req, "browser_key_ref", 40);
        const browser_key_ref = /^[0-9a-f]{24}$/.test(ref) ? ref : null;
        const errors: Errors = {};
        const client = values.kind === "CLIENT_CERTIFICATE";
        const from_browser = client && values.key_source === "browser";
        const from_csr = client && values.key_source === "csr";

        if (!values.name) errors.name = e.required;
        const roles = tokens(values.roles as string);
        const groups = tokens(values.groups as string);
        if (!roles) errors.roles = e.tokens;
        if (!groups) errors.groups = e.tokens;
        const audience = (values.audience as string).split(/[\s,]+/).filter(Boolean);
        if (!audience.length || audience.some((a) => !/^(https?:\/\/[^\s]+|[a-z0-9.-]+\.[a-z]{2,})$/i.test(a))) errors.audience = e.audience;
        const days = Number(values.days);
        if (!/^\d+$/.test(values.days as string) || days < 1 || days > 3650) errors.days = e.days;
        if (client && !values.allow_mtls && !values.allow_signed) errors.allow = e.allow;
        const renew_days = Number(values.renew_days);
        if (client && values.allow_renew && (!/^\d+$/.test(values.renew_days as string) || renew_days < 1 || renew_days > days))
            errors.renew_days = e.renew_days;
        // An attribute certificate is its attributes: it needs at least one.
        if (!client && roles && groups && !roles.length && !groups.length) errors.roles = e.no_attributes;
        const key_type = (KEY_TYPES as readonly string[]).includes(values.key_type as string) ? (values.key_type as KeyType) : "ec-p256";

        // The CA: one that can issue now. With none at all, the first (self-signed) one is made when issuing.
        const authorities = await list_authorities();
        const authority = values.authority_id
            ? authorities.find((a) => a.id === values.authority_id)
            : authorities.find((a) => a.is_default && can_issue(a));
        if (authorities.length && !(authority && can_issue(authority))) errors.authority_id = e.authority;

        let csr: Awaited<ReturnType<typeof checkCsr>> | null = null;
        if (from_browser) {
            csr = browser_csr ? await checkCsr(browser_csr) : null;
            if (!csr?.ok) errors.key_source = e.browser_key;
        } else if (from_csr) {
            if (!values.csr) errors.csr = e.required;
            else {
                csr = await checkCsr(values.csr as string);
                if (!csr.ok) errors.csr = csr.reason === "bad_signature" ? e.csr_signature : csr.reason === "unsupported_key" ? e.csr_key : e.csr;
            }
        }
        // Holder: the fields; without a CN, the CSR's subject, or else CN=<name>.
        let holder_dn: string | null;
        if (!values.dn_cn && csr?.ok && from_csr) holder_dn = normalizeDn(csr.subject);
        else holder_dn = dn_of({ ...values, dn_cn: (values.dn_cn as string) || (values.name as string) || "api" }, errors, e);
        values.dn_c = (values.dn_c as string).toUpperCase();
        if (!holder_dn && !errors.dn_c) errors.dn = e.dn;
        if (!secrets_available()) errors.form = e.no_key;
        if (Object.keys(errors).length) return render_form(res, values, errors);

        const common = {
            authority_id: authority?.id ?? null,
            name: values.name as string,
            description: optional(values.description as string),
            holder_dn: holder_dn!,
            roles: roles!,
            groups: groups!,
            audience,
            days,
            created_by: who(res),
        };
        if (client) {
            const issued = await issue_client_certificate({
                ...common,
                key: csr?.ok ? { csr_public_key: csr.publicKey } : { generate: key_type },
                key_source: from_browser ? "browser" : undefined,
                allow_mtls: values.allow_mtls as boolean,
                allow_signed: values.allow_signed as boolean,
                allow_renew: values.allow_renew as boolean,
                renew_days: values.allow_renew ? renew_days : 14,
            });
            // A generated private key is shown here once: nothing secret is stored or put in a URL. A key made in
            // the browser is put back in by csr.js, from sessionStorage.
            return res.render("portal/api/issued", {
                credential: issued.credential,
                certificate_pem: issued.certificate_pem,
                private_key_pem: issued.private_key_pem,
                browser_key_ref: from_browser ? browser_key_ref : null,
                token: null,
            });
        }
        const issued = await issue_attribute_certificate(common);
        res.render("portal/api/issued", { credential: issued.credential, certificate_pem: null, private_key_pem: null, browser_key_ref: null, token: issued.token });
    }),
);

// ---- One key ----------------------------------------------------------------------------------------

router.get(
    "/:id",
    page,
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential) return next();
        const authority = await get_authority(credential.authority_id);
        const base = `${res.locals.api_base}/${credential.id}`;
        const ca_items = authority?.certificate ? [...pemBlocks(authority.certificate), ...ders(authority.chain)] : [];
        const ca_dl = authority ? ca_downloads(authority, ca_base(res)) : [];
        const revoked = is_revoked(credential);
        let items: ViewerItem[] = [];
        let token = null;
        if (credential.certificate) {
            items = x509_path([...pemBlocks(credential.certificate), ...ca_items], [`${base}/client.pem`, ...ca_dl]);
        } else {
            token = credential_token(credential);
            const ca = x509_path(ca_items, ca_dl);
            items = token ? [await ac_item(token.der, authority?.certificate ?? null, `${base}/token.pem`), ...ca] : ca;
        }
        if (revoked && (credential.certificate || token)) items[0].status = "revoked";
        const [renewed_from, renewed_to] = await Promise.all([
            credential.renewed_from_id ? get_credential(credential.renewed_from_id) : null,
            renewal_of(credential.id),
        ]);
        res.render("portal/api/credential", {
            credential: { ...credential, status: credential_status(credential) },
            renewal: { opens: renewal_opens(credential), from: renewed_from, to: renewed_to, overlap_minutes: RENEWAL_OVERLAP_MS / 60_000 },
            authority,
            token: token?.encoded ?? null,
            items,
            selected: pick(items, req.query.skilriki),
            here: base,
        });
    }),
);

router.get(
    "/:id/client.pem",
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential?.certificate) return next();
        pem_download(res, `${credential.serial}.pem`, credential.certificate);
    }),
);

/** A bearer token as an attribute certificate PEM (openssl can't print those, but it's the token all the same). */
router.get(
    "/:id/token.pem",
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        const token = credential && credential_token(credential);
        if (!token) return next();
        pem_download(res, `${credential!.serial}.ac.pem`, token.pem);
    }),
);

/** Whether a client certificate may renew itself, and how long before expiry. */
router.post(
    "/:id/endurnyjun",
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential || credential.kind !== "CLIENT_CERTIFICATE") return next();
        const days = Number(text(req, "renew_days", 4));
        const lifetime = (credential.not_after.getTime() - credential.not_before.getTime()) / 86_400_000;
        const renew_days = Number.isInteger(days) && days >= 1 && days <= Math.ceil(lifetime) ? days : credential.renew_days;
        await set_renewal(credential.id, checked(req, "allow_renew"), renew_days);
        res.redirect(303, res.locals.url(`${res.locals.api_base}/${credential.id}`));
    }),
);

router.post(
    "/:id/afturkalla",
    h(async (req, res) => {
        await revoke_credential(req.params.id as string);
        res.redirect(res.locals.url(`${res.locals.api_base}/${req.params.id}`));
    }),
);

export const api_keys_router = router;
