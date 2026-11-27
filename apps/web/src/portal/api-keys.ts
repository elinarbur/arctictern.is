import { api_audience, checkCsr, issue_attribute_certificate, issue_client_certificate } from "@/src/api/issue";
import { get_credential, list_authorities, list_credentials, revoke_credential, type CredentialRow } from "@/src/api/store";
import { dnEscape, KEY_TYPES, normalizeDn, type KeyType } from "@arctictern/x509";
import { checked, h, optional, text } from "@/src/portal/forms";
import { settings_page } from "@/src/portal/settings-nav";
import { secrets_available } from "@/src/settings/secrets";
import express, { Request, Response } from "express";

/**
 * API keys in Bakvinnsla, at /bakvinnsla/stillingar/api: issue client certificates (generated key, or a CSR) and
 * attribute certificates (bearer tokens), see who has which, and revoke them. Secrets (a generated private key, a
 * bearer token) are shown once, on the page right after issuing, and never stored. See src/api/.
 */

const page = settings_page("api");
const router = express.Router();

const who = (res: Response): string | null => res.locals.staff?.name ?? null;
const TOKEN = /^[A-Za-z0-9:._/-]{1,100}$/;

router.use((req, res, next) => {
    res.locals.api_base = `${res.locals.portal_root}/stillingar/api`;
    res.locals.api_audience = api_audience();
    res.locals.public_api = `${res.locals.public_url}/api`;
    next();
});

export const credential_status = (c: CredentialRow, now = new Date()) =>
    c.revoked_at ? "revoked" : now > c.not_after ? "expired" : "active";

/** "dns:read, dns:write" / newlines / spaces -> ["dns:read", "dns:write"]; null if any isn't a valid token. */
const tokens = (s: string) => {
    const list = [...new Set(s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
    return list.length <= 20 && list.every((x) => TOKEN.test(x)) ? list : null;
};

router.get(
    "/",
    page,
    h(async (req, res) => {
        const [credentials, authorities] = await Promise.all([list_credentials(), list_authorities()]);
        res.render("portal/api/index", {
            credentials: credentials.map((c) => ({ ...c, status: credential_status(c) })),
            authority: authorities.find((a) => a.active) ?? null,
            secrets_ok: secrets_available(),
        });
    }),
);

router.get(
    "/ca.pem",
    h(async (req, res, next) => {
        const authority = (await list_authorities()).find((a) => a.active);
        if (!authority) return next();
        res.setHeader("Content-Type", "application/x-pem-file");
        res.setHeader("Content-Disposition", 'attachment; filename="arctictern-api-ca.pem"');
        res.send(authority.certificate);
    }),
);

type Values = Record<string, string | boolean>;

const DEFAULTS = (): Values => ({
    kind: "CLIENT_CERTIFICATE",
    key_source: "generate",
    key_type: "ec-p256",
    audience: api_audience(),
    days: "365",
    allow_mtls: true,
    allow_signed: true,
});

const render_form = (res: Response, values: Values, errors: Record<string, string> = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/api/new", { values, errors, key_types: KEY_TYPES, secrets_ok: secrets_available() });

router.get("/nyr", page, (req, res) => render_form(res, DEFAULTS()));

router.post(
    "/",
    page,
    h(async (req: Request, res: Response) => {
        const e = res.locals.t.portal.api_keys.errors;
        const values: Values = {
            name: text(req, "name", 100),
            description: text(req, "description", 500),
            kind: text(req, "kind", 30) === "ATTRIBUTE_CERTIFICATE" ? "ATTRIBUTE_CERTIFICATE" : "CLIENT_CERTIFICATE",
            holder_dn: text(req, "holder_dn", 500),
            roles: text(req, "roles", 2000),
            groups: text(req, "groups", 2000),
            audience: text(req, "audience", 1000),
            days: text(req, "days", 5),
            key_source: text(req, "key_source", 10) === "csr" ? "csr" : "generate",
            key_type: text(req, "key_type", 20),
            csr: text(req, "csr", 20_000),
            allow_mtls: checked(req, "allow_mtls"),
            allow_signed: checked(req, "allow_signed"),
        };
        const errors: Record<string, string> = {};
        const client = values.kind === "CLIENT_CERTIFICATE";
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
        // An attribute certificate is its attributes: it needs at least one.
        if (!client && roles && groups && !roles.length && !groups.length) errors.roles = e.no_attributes;
        const key_type = (KEY_TYPES as readonly string[]).includes(values.key_type as string) ? (values.key_type as KeyType) : "ec-p256";

        let csr: Awaited<ReturnType<typeof checkCsr>> | null = null;
        if (from_csr) {
            if (!values.csr) errors.csr = e.required;
            else {
                csr = await checkCsr(values.csr as string);
                if (!csr.ok) errors.csr = csr.reason === "bad_signature" ? e.csr_signature : csr.reason === "unsupported_key" ? e.csr_key : e.csr;
            }
        }
        // Holder: as typed, else the CSR's subject, else CN=<name>.
        const holder_input = (values.holder_dn as string) || (csr?.ok ? csr.subject : "") || `CN=${dnEscape((values.name as string) || "api")}, O=Arctic Tern ehf.`;
        const holder_dn = normalizeDn(holder_input);
        if (!holder_dn) errors.holder_dn = e.dn;
        if (!secrets_available()) errors.form = e.no_key;
        if (Object.keys(errors).length) return render_form(res, values, errors);

        const common = {
            name: values.name as string,
            description: optional(values.description as string),
            holder_dn: holder_dn!,
            roles: roles!,
            groups: groups!,
            audience,
            days,
            created_by: who(res),
        };
        // Shown once, right here: nothing secret is stored or put in a URL.
        if (client) {
            const issued = await issue_client_certificate({
                ...common,
                key: csr?.ok ? { csr_public_key: csr.publicKey } : { generate: key_type },
                allow_mtls: values.allow_mtls as boolean,
                allow_signed: values.allow_signed as boolean,
            });
            return res.render("portal/api/issued", { credential: issued.credential, certificate_pem: issued.certificate_pem, private_key_pem: issued.private_key_pem, token: null });
        }
        const issued = await issue_attribute_certificate(common);
        res.render("portal/api/issued", { credential: issued.credential, certificate_pem: null, private_key_pem: null, token: issued.token });
    }),
);

router.get(
    "/:id",
    page,
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential) return next();
        res.render("portal/api/credential", { credential: { ...credential, status: credential_status(credential) } });
    }),
);

router.get(
    "/:id/client.pem",
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential?.certificate) return next();
        res.setHeader("Content-Type", "application/x-pem-file");
        res.setHeader("Content-Disposition", `attachment; filename="${credential.serial}.pem"`);
        res.send(credential.certificate);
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
