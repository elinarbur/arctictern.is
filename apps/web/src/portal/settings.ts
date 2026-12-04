import * as payday from "@/src/billing/payday";
import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";
import { contract_config, create_jwt, DEFAULT_API_BASE, VERIFONE_ENVIRONMENTS } from "@/src/payments/verifone";
import { access_router } from "@/src/portal/access";
import { api_keys_router } from "@/src/portal/api-keys";
import { settings_page } from "@/src/portal/settings-nav";
import { h, list, optional, text } from "@/src/portal/forms";
import { hint, secrets_available } from "@/src/settings/secrets";
import {
    create_contract,
    create_credential,
    credential_api_key,
    delete_contract,
    delete_credential,
    delete_payday_settings,
    get_contract,
    get_credential,
    get_payday_settings,
    InUseError,
    list_contracts,
    list_credentials,
    payday_secret,
    save_payday_settings,
    update_contract,
    update_credential,
    type ContractInput,
    type ContractRecord,
    type CredentialInput,
    type CredentialRecord,
} from "@/src/settings/store";
import express, { Request, Response } from "express";

/**
 * Settings component of the staff portal, mounted at /bakvinnsla/stillingar: the Payday connection, and Verifone
 * credentials (API user + key, environment) and contracts (what card payments go through). Everyone signed in to
 * Bakvinnsla can change these for now; this is where a role/claim check goes later.
 */

const component = settings_page;

const CURRENCIES = Object.keys(CURRENCY_EXPONENT) as Currency[];

const router = express.Router();

router.use((req, res, next) => {
    res.locals.settings_base = `${res.locals.portal_root}/stillingar`;
    res.locals.secrets_ok = secrets_available();
    res.locals.secret_hint = hint;
    next();
});

/** Who is saving (shown as "last changed by"). */
const who = (res: Response): string | null => res.locals.staff?.name ?? null;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const is_https = (s: string) => /^https:\/\/[^\s/]+[^\s]*$/.test(s);

router.get("/", (req, res) => res.redirect(res.locals.url(`${res.locals.settings_base}/payday`)));

// ---- Payday ---------------------------------------------------------------------------------------

const render_payday = async (res: Response, form?: { values: Record<string, string>; errors: Record<string, string>; error?: string }) => {
    const saved = await get_payday_settings();
    const secret = saved ? payday_secret(saved) : null;
    const config = await payday.payday_config();

    // Check the connection on every visit: it's the quickest way to see that the credentials work.
    let company: { name?: string; ssn?: string } | null = null;
    let types: payday.PaydayPaymentType[] = [];
    let connection_error: string | null = null;
    if (config) {
        try {
            [company, types] = await Promise.all([payday.company(config), payday.payment_types(config)]);
        } catch (err) {
            connection_error = message(err);
        }
    }

    const values = form?.values ?? {
        client_id: saved?.client_id ?? "",
        api_url: saved?.api_url ?? payday.PAYDAY_URLS.production,
        card_payment_type_id: saved?.card_payment_type_id ?? "",
    };
    res.status(form ? 400 : 200).render("portal/settings/payday", {
        saved,
        secret_hint: hint(secret),
        secret_broken: !!saved && !secret,
        config,
        company,
        types,
        connection_error,
        values,
        errors: form?.errors ?? {},
        save_error: form?.error ?? null,
        urls: payday.PAYDAY_URLS,
    });
};

router.get("/payday", component("payday"), h(async (req, res) => render_payday(res)));

router.post(
    "/payday",
    component("payday"),
    h(async (req, res) => {
        const e = res.locals.t.portal.settings.errors;
        const values = {
            client_id: text(req, "client_id", 200),
            api_url: text(req, "api_url", 200),
            card_payment_type_id: text(req, "card_payment_type_id", 100),
        };
        const client_secret = text(req, "client_secret", 500);
        const errors: Record<string, string> = {};
        const saved = await get_payday_settings();
        const saved_secret = saved ? payday_secret(saved) : null;

        if (!values.client_id) errors.client_id = e.required;
        if (!client_secret && !saved_secret) errors.client_secret = e.required;
        if (!Object.values(payday.PAYDAY_URLS).includes(values.api_url)) values.api_url = payday.PAYDAY_URLS.production;
        if (Object.keys(errors).length) return render_payday(res, { values, errors });

        try {
            await save_payday_settings(
                { client_id: values.client_id, client_secret: client_secret || null, api_url: values.api_url, card_payment_type_id: optional(values.card_payment_type_id) },
                who(res),
            );
        } catch (err) {
            return render_payday(res, { values, errors: {}, error: `${e.save_failed}: ${message(err)}` });
        }
        res.redirect(res.locals.url(`${res.locals.settings_base}/payday`));
    }),
);

router.post(
    "/payday/aftengja",
    h(async (req, res) => {
        await delete_payday_settings();
        res.redirect(res.locals.url(`${res.locals.settings_base}/payday`));
    }),
);

// ---- Verifone: overview --------------------------------------------------------------------------------

const environment_label = (res: Response, api_base: string) => {
    const env = VERIFONE_ENVIRONMENTS.find((e) => e.api_base === api_base);
    const names = res.locals.t.portal.settings.verifone.environments;
    return env ? names[env.key] : api_base;
};

router.get(
    "/verifone",
    component("verifone"),
    h(async (req, res) => {
        const [contracts, credentials] = await Promise.all([list_contracts(), list_credentials()]);
        const by_id = new Map(credentials.map((c) => [c.id, c]));
        res.render("portal/settings/verifone", {
            contracts: contracts.map((c) => ({ ...c, credential: by_id.get(c.credential_id) ?? null })),
            // Every currency, with the contract card payments in it go through (or none).
            coverage: CURRENCIES.map((currency) => ({ currency, contract: contracts.find((c) => c.currencies.includes(currency)) ?? null })),
            credentials: credentials.map((c) => ({
                ...c,
                key_hint: hint(credential_api_key(c)),
                environment: environment_label(res, c.api_base),
                contracts: contracts.filter((k) => k.credential_id === c.id),
            })),
            environment_label: (api_base: string) => environment_label(res, api_base),
        });
    }),
);

// ---- Verifone: credentials ------------------------------------------------------------------------------

type CredentialValues = { name: string; user_id: string; api_base: string; api_base_custom: string };

/** Reads credential fields (optionally with a prefix, for the quick-create fields on the contract form). */
const read_credential = (req: Request, res: Response, prefix: string, existing: CredentialRecord | null) => {
    const e = res.locals.t.portal.settings.errors;
    const values: CredentialValues = {
        name: text(req, `${prefix}name`, 100),
        user_id: text(req, `${prefix}user_id`, 200),
        api_base: text(req, `${prefix}api_base`, 200) || DEFAULT_API_BASE,
        api_base_custom: text(req, `${prefix}api_base_custom`, 200),
    };
    const api_key = text(req, `${prefix}api_key`, 500);
    const errors: Record<string, string> = {};
    const api_base = (values.api_base === "custom" ? values.api_base_custom : values.api_base).replace(/\/+$/, "");

    if (!values.name) errors[`${prefix}name`] = e.required;
    if (!values.user_id) errors[`${prefix}user_id`] = e.required;
    if (!api_key && !(existing && credential_api_key(existing))) errors[`${prefix}api_key`] = e.required;
    if (!is_https(api_base)) errors[`${prefix}api_base_custom`] = e.url_invalid;

    const input: CredentialInput = { name: values.name, user_id: values.user_id, api_base, api_key: api_key || null };
    return { values, errors, input };
};

const credential_values = (c: CredentialRecord | null): CredentialValues => {
    const known = !c || VERIFONE_ENVIRONMENTS.some((e) => e.api_base === c.api_base);
    return {
        name: c?.name ?? "",
        user_id: c?.user_id ?? "",
        api_base: !c ? DEFAULT_API_BASE : known ? c.api_base : "custom",
        api_base_custom: known ? "" : (c?.api_base ?? ""),
    };
};

const render_credential = (res: Response, editing: CredentialRecord | null, values: CredentialValues, errors: Record<string, string> = {}, error: string | null = null) =>
    res.status(Object.keys(errors).length || error ? 400 : 200).render("portal/settings/credential-form", {
        editing,
        values,
        errors,
        save_error: error,
        key_hint: editing ? hint(credential_api_key(editing)) : null,
        key_broken: !!editing && !credential_api_key(editing),
        environments: VERIFONE_ENVIRONMENTS,
    });

router.get("/verifone/audkenni/nyr", component("verifone"), (req, res) => render_credential(res, null, credential_values(null)));

router.post(
    "/verifone/audkenni",
    component("verifone"),
    h(async (req, res) => {
        const { values, errors, input } = read_credential(req, res, "", null);
        if (Object.keys(errors).length) return render_credential(res, null, values, errors);
        try {
            await create_credential(input, who(res));
        } catch (err) {
            return render_credential(res, null, values, {}, `${res.locals.t.portal.settings.errors.save_failed}: ${message(err)}`);
        }
        res.redirect(res.locals.url(`${res.locals.settings_base}/verifone`));
    }),
);

router.get(
    "/verifone/audkenni/:id",
    component("verifone"),
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential) return next();
        render_credential(res, credential, credential_values(credential));
    }),
);

router.post(
    "/verifone/audkenni/:id",
    component("verifone"),
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential) return next();
        const { values, errors, input } = read_credential(req, res, "", credential);
        if (Object.keys(errors).length) return render_credential(res, credential, values, errors);
        try {
            await update_credential(credential.id, input, who(res));
        } catch (err) {
            return render_credential(res, credential, values, {}, `${res.locals.t.portal.settings.errors.save_failed}: ${message(err)}`);
        }
        res.redirect(res.locals.url(`${res.locals.settings_base}/verifone`));
    }),
);

router.post(
    "/verifone/audkenni/:id/eyda",
    component("verifone"),
    h(async (req, res, next) => {
        const credential = await get_credential(req.params.id as string);
        if (!credential) return next();
        try {
            await delete_credential(credential.id);
        } catch (err) {
            if (!(err instanceof InUseError)) throw err;
            return render_credential(res, credential, credential_values(credential), {}, res.locals.t.portal.settings.verifone.in_use);
        }
        res.redirect(res.locals.url(`${res.locals.settings_base}/verifone`));
    }),
);

// ---- Verifone: contracts --------------------------------------------------------------------------------

type ContractValues = Record<Exclude<keyof ContractInput, "currencies">, string> & { currencies: Currency[] };

const contract_values = (c: ContractRecord | null, credentials: CredentialRecord[]): ContractValues => ({
    name: c?.name ?? "",
    payment_provider_contract: c?.payment_provider_contract ?? "",
    threeds_contract_id: c?.threeds_contract_id ?? "",
    entity_id: c?.entity_id ?? "",
    token_scope_id: c?.token_scope_id ?? "",
    public_key: c?.public_key ?? "",
    public_key_alias: c?.public_key_alias ?? "",
    // No credentials yet: start with the quick-create fields open.
    credential_id: c?.credential_id ?? (credentials.length ? credentials[0].id : "__new__"),
    currencies: c?.currencies ?? [],
});

const render_contract = async (
    res: Response,
    editing: ContractRecord | null,
    values: ContractValues,
    extra: { errors?: Record<string, string>; credential_values?: CredentialValues; error?: string | null; test?: { ok: boolean; message: string } | null } = {},
) => {
    const [credentials, contracts] = await Promise.all([list_credentials(), list_contracts()]);
    // Which other contract has each currency now (choosing it here moves it).
    const taken = Object.fromEntries(
        contracts.filter((c) => c.id !== editing?.id).flatMap((c) => c.currencies.map((cur) => [cur, c.name])),
    ) as Partial<Record<Currency, string>>;
    res.status(Object.keys(extra.errors ?? {}).length || extra.error ? 400 : 200).render("portal/settings/contract-form", {
        currencies: CURRENCIES,
        taken,
        editing,
        values,
        errors: extra.errors ?? {},
        save_error: extra.error ?? null,
        test: extra.test ?? null,
        credentials: credentials.map((c) => ({ ...c, environment: environment_label(res, c.api_base) })),
        credential_values: extra.credential_values ?? credential_values(null),
        environments: VERIFONE_ENVIRONMENTS,
    });
};

const read_contract = (req: Request, res: Response) => {
    const e = res.locals.t.portal.settings.errors;
    const values: ContractValues = {
        name: text(req, "name", 100),
        payment_provider_contract: text(req, "payment_provider_contract", 100),
        threeds_contract_id: text(req, "threeds_contract_id", 100),
        entity_id: text(req, "entity_id", 100),
        token_scope_id: text(req, "token_scope_id", 100),
        public_key: text(req, "public_key", 10_000),
        public_key_alias: text(req, "public_key_alias", 200),
        credential_id: text(req, "credential_id", 40),
        currencies: CURRENCIES.filter((c) => list(req, "currencies", 3).includes(c)),
    };
    const errors: Record<string, string> = {};
    for (const k of ["name", "payment_provider_contract", "threeds_contract_id", "entity_id", "public_key", "public_key_alias"] as const) {
        if (!values[k]) errors[k] = e.required;
    }
    if (!values.credential_id) errors.credential_id = e.credential_required;
    return { values, errors };
};

/** Saves a contract (new or existing), creating its credential first when "new credential" was chosen. */
const save_contract = async (req: Request, res: Response, editing: ContractRecord | null) => {
    const { values, errors } = read_contract(req, res);
    const quick = values.credential_id === "__new__";
    const cred = quick ? read_credential(req, res, "credential_", null) : null;
    if (cred) Object.assign(errors, cred.errors);
    if (!quick && !(await get_credential(values.credential_id))) errors.credential_id = res.locals.t.portal.settings.errors.credential_required;
    if (Object.keys(errors).length) return render_contract(res, editing, values, { errors, credential_values: cred?.values });

    try {
        const credential_id = cred ? (await create_credential(cred.input, who(res))).id : values.credential_id;
        const input: ContractInput = { ...values, token_scope_id: optional(values.token_scope_id), credential_id };
        const id = editing ? (await update_contract(editing.id, input, who(res)), editing.id) : (await create_contract(input, who(res))).id;
        res.redirect(res.locals.url(`${res.locals.settings_base}/verifone/samningar/${id}`));
    } catch (err) {
        return render_contract(res, editing, values, { credential_values: cred?.values, error: `${res.locals.t.portal.settings.errors.save_failed}: ${message(err)}` });
    }
};

router.get(
    "/verifone/samningar/nyr",
    component("verifone"),
    h(async (req, res) => render_contract(res, null, contract_values(null, await list_credentials()))),
);

router.post("/verifone/samningar", component("verifone"), h(async (req, res) => save_contract(req, res, null)));

router.get(
    "/verifone/samningar/:id",
    component("verifone"),
    h(async (req, res, next) => {
        const contract = await get_contract(req.params.id as string);
        if (!contract) return next();
        await render_contract(res, contract, contract_values(contract, []));
    }),
);

router.post(
    "/verifone/samningar/:id",
    component("verifone"),
    h(async (req, res, next) => {
        const contract = await get_contract(req.params.id as string);
        if (!contract) return next();
        await save_contract(req, res, contract);
    }),
);

/** Asks Verifone for a 3DS JWT with this contract and its credential: proves both work, charges nothing. */
router.post(
    "/verifone/samningar/:id/profa",
    component("verifone"),
    h(async (req, res, next) => {
        const contract = await get_contract(req.params.id as string);
        if (!contract) return next();
        const t = res.locals.t.portal.settings;
        const credential = await get_credential(contract.credential_id);
        const config = credential ? contract_config(contract, credential) : null;
        let test: { ok: boolean; message: string };
        if (!config) test = { ok: false, message: t.bad_key };
        else {
            try {
                await create_jwt(config);
                test = { ok: true, message: t.test.ok };
            } catch (err) {
                test = { ok: false, message: `${t.test.failed}: ${message(err)}` };
            }
        }
        await render_contract(res, contract, contract_values(contract, []), { test });
    }),
);

router.post(
    "/verifone/samningar/:id/eyda",
    h(async (req, res) => {
        await delete_contract(req.params.id as string);
        res.redirect(res.locals.url(`${res.locals.settings_base}/verifone`));
    }),
);

router.use("/api", api_keys_router);
router.use("/adgangur", access_router);

export const settings_component = router;
