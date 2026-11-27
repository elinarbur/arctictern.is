import "@/src/env";
import type { Currency } from "@/src/payments/types";
import { contract_for_currency, credential_api_key, get_credential, settings_version, type ContractRecord, type CredentialRecord } from "@/src/settings/store";
import { randomUUID } from "crypto";

/**
 * Verifone eCommerce, server-to-server with 3-D Secure (Cardinal).
 * https://docs.verifone.com/online-payments/api-integration/server-to-server-payments-with-3d-secure-setup-guide/server-to-server-payments-with-3d-secure
 *
 * Flow (driven by static/js/checkout.js + src/payments/checkout.ts):
 *   1. create_jwt()           -> browser runs Cardinal Songbird device data collection, gets a sessionId
 *   2. browser encrypts the card with verifone.js (we never see the PAN)
 *   3. lookup()               -> frictionless result, or a challenge for the browser to show
 *   4. validate_jwt()         -> after a challenge, verify the result JWT server side
 *   5. authorize()            -> card transaction with the 3DS result attached
 */

const PROD_SONGBIRD = "https://static.client.cardinaltrusted.com/songbird/v2.1.0/songbird.js";
const STAGING_SONGBIRD = "https://cas.static.client.cardinaltrusted.com/songbird/v2.1.0/songbird.js";

/** Known Verifone environments: API base, and the browser scripts that belong with it. */
export const VERIFONE_ENVIRONMENTS = [
    { key: "emea", api_base: "https://emea.gsc.verifone.cloud", js_url: "https://emea.jsclient.verifone.cloud/verifone.js", songbird_url: PROD_SONGBIRD },
    { key: "sandbox", api_base: "https://cst.test-gsc.vfims.com", js_url: "https://cst.jsclient.vficloud.net/verifone.js", songbird_url: STAGING_SONGBIRD },
] as const;
export const DEFAULT_API_BASE = VERIFONE_ENVIRONMENTS[0].api_base;

/** The browser scripts for an API base: a known environment's, else production EMEA's (sandbox-looking hosts get the sandbox ones). */
const client_urls = (api_base: string) => {
    const known = VERIFONE_ENVIRONMENTS.find((e) => e.api_base === api_base.replace(/\/+$/, ""));
    const sandbox = known ? known.key === "sandbox" : /test|cst\./.test(api_base);
    const env = known ?? VERIFONE_ENVIRONMENTS[sandbox ? 1 : 0];
    return { verifone_js_url: env.js_url, songbird_url: env.songbird_url };
};

/** A contract (Bakvinnsla -> Stillingar -> Verifone) with its credential, as the API calls use it. */
export type VerifoneConfig = {
    contract_id: string;
    contract_name: string;
    api_base: string;
    user_id: string;
    api_key: string;
    payment_provider_contract: string;
    threeds_contract_id: string;
    /** Organisation (entity) UID and token scope: kept with the contract, for tokenisation later. */
    entity_id: string | null;
    token_scope_id: string | null;
    /** "Secure Card Capture Key" (public, goes to the browser) and its alias (goes in API requests). */
    card_capture_key: string;
    card_capture_key_alias: string;
    verifone_js_url: string;
    songbird_url: string;
    /** SRI hash for songbird.js. Cardinal requires one from 1 Feb 2027; get it from Verifone/Cardinal support. */
    songbird_integrity: string;
};

/** A contract + its credential as the config the API calls use. Null if the API key can't be decrypted. */
export const contract_config = (contract: ContractRecord, credential: CredentialRecord): VerifoneConfig | null => {
    const api_key = credential_api_key(credential);
    if (!api_key) return null;
    const api_base = credential.api_base.replace(/\/+$/, "");
    return {
        contract_id: contract.id,
        contract_name: contract.name,
        api_base,
        user_id: credential.user_id,
        api_key,
        payment_provider_contract: contract.payment_provider_contract,
        threeds_contract_id: contract.threeds_contract_id,
        entity_id: contract.entity_id,
        token_scope_id: contract.token_scope_id,
        card_capture_key: contract.public_key,
        card_capture_key_alias: contract.public_key_alias,
        ...client_urls(api_base),
        songbird_integrity: process.env.CARDINAL_SONGBIRD_INTEGRITY ?? "",
    };
};

const config_cache = new Map<Currency, { version: number; at: number; config: VerifoneConfig | null }>();

/**
 * The config for card payments in `currency`: the contract that has that currency, with its credential.
 * Null when no contract has it (or its API key can't be decrypted). Cached until settings change.
 */
export const verifone_config = async (currency: Currency): Promise<VerifoneConfig | null> => {
    const cached = config_cache.get(currency);
    if (cached && cached.version === settings_version() && Date.now() - cached.at < 60_000) return cached.config;
    const contract = await contract_for_currency(currency);
    const credential = contract ? await get_credential(contract.credential_id) : null;
    const config = contract && credential ? contract_config(contract, credential) : null;
    config_cache.set(currency, { version: settings_version(), at: Date.now(), config });
    return config;
};

export class VerifoneError extends Error {
    constructor(
        message: string,
        readonly http_status: number | null,
        readonly body: unknown,
    ) {
        super(message);
    }
}

const request = async <T>(
    c: VerifoneConfig,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
): Promise<T> => {
    const res = await fetch(c.api_base + path, {
        method,
        headers: {
            Authorization: "Basic " + Buffer.from(`${c.user_id}:${c.api_key}`).toString("base64"),
            "Content-Type": "application/json",
            Accept: "application/json",
            ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
    });

    const text = await res.text();
    let json: unknown = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        json = text;
    }

    if (!res.ok) {
        const message = (json as { message?: string } | null)?.message ?? res.statusText;
        throw new VerifoneError(`Verifone ${method} ${path}: ${res.status} ${message}`, res.status, json);
    }

    return json as T;
};

// ---- 3-D Secure -------------------------------------------------------------------------------

/** Single use, valid for 2 hours. Initialises Cardinal Songbird in the browser. */
export const create_jwt = async (c: VerifoneConfig) => {
    const res = await request<{ jwt: string }>(c, "POST", "/oidc/3ds-service/v2/jwt/create", {
        threeds_contract_id: c.threeds_contract_id,
    });

    return res.jwt;
};

export type LookupInput = {
    amount: number;
    currency_code: string;
    merchant_reference: string;
    encrypted_card: string;
    /** Cardinal Songbird sessionId from payments.setupComplete */
    device_info_id: string;
    email: string;
    billing_first_name: string;
    billing_last_name: string;
    billing_address_1: string;
    billing_city: string;
    billing_postal_code?: string;
    billing_country_code: string;
    device_data_info?: Record<string, unknown>;
};

/** The fields of a 3DS result we keep and forward to the authorisation. */
export type ThreedsResult = {
    eci_flag?: string;
    enrolled?: string;
    cavv?: string;
    cavv_algorithm?: string;
    xid?: string;
    pares_status?: string;
    signature_verification?: string;
    threeds_version?: string;
    ds_transaction_id?: string;
    error_no?: string;
    error_desc?: string;
};

export type LookupResponse = ThreedsResult & {
    authentication_id: string;
    transaction_id?: string;
    acs_url?: string;
    payload?: string;
    challenge_required?: string;
    card_brand?: string;
    reason_code?: string;
    reason_desc?: string;
};

/** Truncate to Verifone's field limits rather than having the whole request rejected. */
const cut = (s: string | undefined, max: number) => (s === undefined ? undefined : s.slice(0, max));

export const lookup = async (c: VerifoneConfig, input: LookupInput) => {
    return request<LookupResponse>(c, "POST", "/oidc/3ds-service/v2/lookup", {
        threeds_contract_id: c.threeds_contract_id,
        public_key_alias: c.card_capture_key_alias,
        ...input,
        billing_first_name: cut(input.billing_first_name, 22),
        billing_last_name: cut(input.billing_last_name, 22),
        billing_address_1: cut(input.billing_address_1, 50),
        billing_city: cut(input.billing_city, 50),
        billing_postal_code: cut(input.billing_postal_code, 16),
        merchant_reference: cut(input.merchant_reference, 50),
        device_channel: "Browser",
    });
};

export type ValidateResponse = {
    authentication_id: string;
    action_code?: string;
    error_no?: string | number;
    error_desc?: string;
    validation_result?: ThreedsResult;
};

/** Verify the JWT Cardinal hands the browser after a challenge (payments.validated). */
export const validate_jwt = async (c: VerifoneConfig, authentication_id: string, jwt: string) => {
    return request<ValidateResponse>(c, "POST", "/oidc/3ds-service/v2/jwt/validate", {
        authentication_id,
        jwt,
        threeds_contract_id: c.threeds_contract_id,
    });
};

/**
 * Whether a (final) 3DS result is good enough to send for authorisation.
 * Y = authenticated, A = attempted (issuer not participating, liability still shifts).
 * Everything else (N, U, R, C, missing) we refuse rather than authorise without SCA.
 */
export const threeds_ok = (r: ThreedsResult) =>
    (r.pares_status === "Y" || r.pares_status === "A") &&
    r.signature_verification !== "N" &&
    (r.error_no === undefined || String(r.error_no) === "0");

// ---- Card transaction -------------------------------------------------------------------------

export type AuthorizeInput = {
    amount: number;
    currency_code: string;
    merchant_reference: string;
    sales_description?: string;
    encrypted_card: string;
    card_brand?: string;
    threed_authentication: ThreedsResult;
    customer_ip?: string;
    user_agent?: string;
    customer_details: {
        first_name: string;
        last_name: string;
        email_address: string;
        billing: { address_1: string; city: string; postal_code?: string; country: string };
    };
};

export type TransactionResponse = {
    id: string;
    status: string;
    reason_code?: string;
    status_reason?: string;
    authorization_code?: string;
    blocked?: boolean;
    amount?: number;
    merchant_reference?: string;
    card_details?: { masked_card_number?: string };
    [key: string]: unknown;
};

/** Verifone card brand enum, from the names Cardinal/lookup use ("Visa", "MasterCard", ...). */
const CARD_BRANDS = ["AMEX", "CB", "DINERS", "DISCOVER", "JCB", "MAESTRO", "MASTERCARD", "VISA", "UPI"];
const normalise_brand = (brand?: string) => {
    const b = brand?.toUpperCase().replace(/[^A-Z]/g, "");
    if (b === "AMERICANEXPRESS") return "AMEX";
    return b && CARD_BRANDS.includes(b) ? b : undefined;
};

/**
 * Sale (authorise + capture). Sends an idempotency key, and if the call times out or 5xx's, asks
 * Verifone to reverse it with the same key so a payment we can't see the result of is never left standing.
 */
export const authorize = async (c: VerifoneConfig, input: AuthorizeInput) => {
    const idempotency_key = randomUUID();
    const { customer_details: cd } = input;

    const body = {
        payment_provider_contract: c.payment_provider_contract,
        public_key_alias: c.card_capture_key_alias,
        amount: input.amount,
        currency_code: input.currency_code,
        encrypted_card: input.encrypted_card,
        card_brand: normalise_brand(input.card_brand),
        merchant_reference: cut(input.merchant_reference, 50),
        sales_description: cut(input.sales_description, 200),
        shopper_interaction: "ECOMMERCE",
        capture_now: true,
        customer_ip: cut(input.customer_ip, 15),
        user_agent: cut(input.user_agent, 256),
        threed_authentication: input.threed_authentication,
        customer_details: {
            first_name: cd.first_name,
            last_name: cd.last_name,
            email_address: cd.email_address,
            billing: {
                address_1: cut(cd.billing.address_1, 40),
                city: cut(cd.billing.city, 28),
                postal_code: cut(cd.billing.postal_code, 10),
                country: cd.billing.country,
            },
        },
    };

    try {
        const res = await request<TransactionResponse>(c, "POST", "/oidc/api/v2/transactions/card", body, {
            "x-vfi-api-idempotencykey": idempotency_key,
        });
        return { idempotency_key, response: res };
    } catch (err) {
        const status = err instanceof VerifoneError ? err.http_status : null;
        const reversal = (err instanceof VerifoneError && (err.body as { reversal_status?: string })?.reversal_status) || null;

        if (status === null || status >= 500 || reversal === "REQUIRED") {
            await reverse(c, idempotency_key).catch((e) =>
                console.error(`[verifone] reversal for ${idempotency_key} failed, check Verifone Central:`, e),
            );
        }

        throw err;
    }
};

/** Technical reversal of a card transaction whose outcome we don't know. */
export const reverse = (c: VerifoneConfig, idempotency_key: string) =>
    request(c, "POST", "/oidc/api/v2/transactions/reverse", undefined, { "x-vfi-api-idempotencykey": idempotency_key });

export const authorized = (res: TransactionResponse) => res.status === "AUTHORIZED" && res.blocked !== true;
