import { decide } from "@/src/access/gate";
import { BUILT_IN_EXEMPT, exempt_reason, normalize_path, pattern_error } from "@/src/access/match";
import {
    active_rules,
    create_credential,
    create_rule,
    delete_credential,
    delete_rule,
    get_credential,
    get_rule,
    list_credentials,
    list_rules,
    move_rule,
    update_credential,
    update_rule,
    type CredentialRow,
    type RuleAction,
    type RuleRow,
} from "@/src/access/store";
import { set_form_error_headers } from "@/src/portal/error-headers";
import { checked, h, list, optional, query, text } from "@/src/portal/forms";
import { settings_page } from "@/src/portal/settings-nav";
import { generate_password, hash_password } from "@/src/settings/passwords";
import express, { Request, Response } from "express";

/**
 * Bakvinnsla → Stillingar → Aðgangsstýring (/bakvinnsla/stillingar/adgangur): the access rules for public routes and the
 * logins they accept. The gate itself is src/access/gate.ts.
 */

const page = settings_page("access");
const router = express.Router();

type Values = Record<string, string | boolean | string[]>;
type Errors = Record<string, string>;

const base = (res: Response) => `${res.locals.portal_root}/stillingar/adgangur`;
const USERNAME = /^[^:\s][^:]{0,99}$/;

router.use((req, res, next) => {
    res.locals.access_base = base(res);
    next();
});

/** What the tester says about a path. */
const test_path = async (raw: string) => {
    const path = raw.startsWith("/") ? raw.split(/[?#]/)[0] : `/${raw.split(/[?#]/)[0]}`;
    const normalized = normalize_path(path);
    const exempt = exempt_reason(normalized);
    if (exempt) return { path, normalized, exempt, rule: null };
    const rule = decide(await active_rules(), path);
    return { path, normalized, exempt: null, rule: rule ? { id: rule.id, position: rule.position, pattern: rule.pattern, action: rule.action } : null };
};

router.get(
    "/",
    page,
    h(async (req, res) => {
        const [rules, credentials] = await Promise.all([list_rules(), list_credentials()]);
        const slod = query(req, "slod").slice(0, 500);
        res.render("portal/settings/access", {
            rules,
            credentials,
            names: new Map(credentials.map((c) => [c.id, c.name])),
            used_by: (id: string) => rules.filter((r) => r.credential_ids.includes(id)),
            exempt: BUILT_IN_EXEMPT,
            test: slod ? await test_path(slod) : null,
            slod,
            saved: query(req, "vistad"),
        });
    }),
);

// ---- Rules ------------------------------------------------------------------------------------------

const render_rule = async (res: Response, rule: RuleRow | null, values: Values, errors: Errors = {}) => {
    const [rules, credentials] = await Promise.all([list_rules(), list_credentials()]);
    set_form_error_headers(res, errors, "access_rule_invalid");
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/settings/access-rule", {
        rule,
        rules: rules.filter((r) => r.id !== rule?.id),
        credentials,
        values,
        errors,
    });
};

const rule_values = (r: RuleRow): Values => ({
    pattern: r.pattern,
    action: r.action,
    credential_ids: r.credential_ids,
    realm: r.realm ?? "",
    note: r.note ?? "",
    enabled: r.enabled,
});

router.get(
    "/reglur/ny",
    page,
    h(async (req, res) => {
        const pattern = query(req, "slod");
        await render_rule(res, null, {
            pattern: pattern || "",
            action: "AUTH",
            credential_ids: [],
            realm: "",
            note: "",
            enabled: true,
            position: "",
            new_password: generate_password(),
        });
    }),
);

/** Reads and checks the rule form. On success, also creates the inline login if one was filled in. */
const read_rule = async (req: Request, res: Response) => {
    const e = res.locals.t.portal.access.errors;
    const credentials = await list_credentials();
    const values: Values = {
        pattern: text(req, "pattern", 400),
        action: text(req, "action") === "ALLOW" ? "ALLOW" : "AUTH",
        credential_ids: list(req, "credential_ids").filter((id) => credentials.some((c) => c.id === id)),
        realm: text(req, "realm", 100),
        note: text(req, "note", 300),
        enabled: checked(req, "enabled"),
        position: text(req, "position", 10),
        new_username: text(req, "new_username", 100),
        new_password: text(req, "new_password", 200),
    };
    const errors: Errors = {};
    const pe = pattern_error(values.pattern as string);
    if (!values.pattern) errors.pattern = e.pattern_empty;
    else if (pe) errors.pattern = e[`pattern_${pe}`];
    // The form always fills in a generated password, so only a username means "create a login here". An ALLOW rule
    // takes no logins: its (hidden) login fields are ignored.
    if (wants_inline_login(values)) {
        if (!USERNAME.test(values.new_username as string)) errors.new_username = e.username;
        if (!values.new_password) errors.new_password = e.password;
    }
    return { values, errors };
};

const wants_inline_login = (values: Values) => values.action === "AUTH" && !!values.new_username;

const with_inline_login = async (values: Values) => {
    const ids = values.credential_ids as string[];
    if (!wants_inline_login(values)) return ids;
    const id = await create_credential({
        name: (values.realm as string) || (values.pattern as string),
        username: values.new_username as string,
        password_hash: await hash_password(values.new_password as string),
    });
    return [...ids, id];
};

const rule_data = (values: Values, credential_ids: string[]) => ({
    pattern: values.pattern as string,
    action: values.action as RuleAction,
    credential_ids: values.action === "AUTH" ? credential_ids : [],
    realm: optional(values.realm as string),
    note: optional(values.note as string),
    enabled: values.enabled as boolean,
});

router.post(
    "/reglur",
    page,
    h(async (req, res) => {
        const { values, errors } = await read_rule(req, res);
        if (Object.keys(errors).length) return render_rule(res, null, values, errors);
        const position = Number(values.position) || null;
        await create_rule(rule_data(values, await with_inline_login(values)), position);
        res.redirect(303, res.locals.url(`${base(res)}?vistad=regla`));
    }),
);

router.get(
    "/reglur/:id",
    page,
    h(async (req, res, next) => {
        const rule = await get_rule(String(req.params.id));
        if (!rule) return next();
        await render_rule(res, rule, { ...rule_values(rule), new_password: generate_password() });
    }),
);

router.post(
    "/reglur/:id",
    page,
    h(async (req, res, next) => {
        const rule = await get_rule(String(req.params.id));
        if (!rule) return next();
        const { values, errors } = await read_rule(req, res);
        if (Object.keys(errors).length) return render_rule(res, rule, values, errors);
        await update_rule(rule.id, rule_data(values, await with_inline_login(values)));
        res.redirect(303, res.locals.url(`${base(res)}?vistad=regla`));
    }),
);

router.post(
    "/reglur/:id/faera",
    page,
    h(async (req, res, next) => {
        const rule = await get_rule(String(req.params.id));
        if (!rule) return next();
        await move_rule(rule.id, text(req, "dir") === "up" ? -1 : 1);
        res.redirect(303, res.locals.url(base(res)));
    }),
);

router.post(
    "/reglur/:id/eyda",
    page,
    h(async (req, res, next) => {
        const rule = await get_rule(String(req.params.id));
        if (!rule) return next();
        await delete_rule(rule.id);
        res.redirect(303, res.locals.url(base(res)));
    }),
);

// ---- Logins -----------------------------------------------------------------------------------------

const render_login = async (res: Response, login: CredentialRow | null, values: Values, errors: Errors = {}) => {
    const rules = await list_rules();
    set_form_error_headers(res, errors, "access_login_invalid");
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/settings/access-login", {
        login,
        used_by: login ? rules.filter((r) => r.credential_ids.includes(login.id)) : [],
        values,
        errors,
    });
};

router.get("/notendur/nyr", page, h(async (req, res) => render_login(res, null, { name: "", username: "", password: generate_password() })));

const read_login = (req: Request, res: Response, existing: CredentialRow | null) => {
    const e = res.locals.t.portal.access.errors;
    const values: Values = { name: text(req, "name", 100), username: text(req, "username", 100), password: text(req, "password", 200) };
    const errors: Errors = {};
    if (!values.name) errors.name = e.name;
    if (!USERNAME.test(values.username as string)) errors.username = e.username;
    // Editing: an empty password keeps the current one.
    if (!existing && !values.password) errors.password = e.password;
    return { values, errors };
};

router.post(
    "/notendur",
    page,
    h(async (req, res) => {
        const { values, errors } = read_login(req, res, null);
        if (Object.keys(errors).length) return render_login(res, null, values, errors);
        await create_credential({ name: values.name as string, username: values.username as string, password_hash: await hash_password(values.password as string) });
        res.redirect(303, res.locals.url(`${base(res)}?vistad=notandi`));
    }),
);

router.get(
    "/notendur/:id",
    page,
    h(async (req, res, next) => {
        const login = await get_credential(String(req.params.id));
        if (!login) return next();
        await render_login(res, login, { name: login.name, username: login.username, password: "" });
    }),
);

router.post(
    "/notendur/:id",
    page,
    h(async (req, res, next) => {
        const login = await get_credential(String(req.params.id));
        if (!login) return next();
        const { values, errors } = read_login(req, res, login);
        if (Object.keys(errors).length) return render_login(res, login, values, errors);
        await update_credential(login.id, {
            name: values.name as string,
            username: values.username as string,
            ...(values.password ? { password_hash: await hash_password(values.password as string) } : {}),
        });
        res.redirect(303, res.locals.url(`${base(res)}?vistad=notandi`));
    }),
);

router.post(
    "/notendur/:id/eyda",
    page,
    h(async (req, res, next) => {
        const login = await get_credential(String(req.params.id));
        if (!login) return next();
        await delete_credential(login.id);
        res.redirect(303, res.locals.url(base(res)));
    }),
);

export const access_router = router;
