import { db, is_id, new_id } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";
import { CURRENCY_EXPONENT, type Currency } from "@/src/payments/types";
import { decrypt, encrypt } from "@/src/settings/secrets";

/**
 * Integration settings set in Bakvinnsla: the Payday connection, and Verifone credentials and contracts.
 * Postgres via Prisma, or in memory in demo mode (lost on restart, like the other sample data).
 *
 * Secrets are encrypted on the way in; `*_secret()` / `credential_api_key()` decrypt them for the integrations.
 * Every change bumps `settings_version()`, so the integrations' caches (src/billing/payday.ts,
 * src/payments/verifone.ts) pick it up straight away.
 */

export type PaydaySettingsRecord = {
    client_id: string;
    client_secret: string;
    api_url: string;
    card_payment_type_id: string | null;
    updated_at: Date;
    updated_by: string | null;
};

export type CredentialRecord = {
    id: string;
    name: string;
    user_id: string;
    api_key: string;
    api_base: string;
    created_at: Date;
    updated_at: Date;
    updated_by: string | null;
};

export type ContractRecord = {
    id: string;
    name: string;
    payment_provider_contract: string;
    threeds_contract_id: string;
    entity_id: string;
    token_scope_id: string | null;
    public_key: string;
    public_key_alias: string;
    credential_id: string;
    /** Card payments in these currencies go through this contract. Each currency is on at most one contract. */
    currencies: Currency[];
    created_at: Date;
    updated_at: Date;
    updated_by: string | null;
};

export type CredentialInput = { name: string; user_id: string; api_base: string; /** null = keep the saved one */ api_key: string | null };
export type ContractInput = Omit<ContractRecord, "id" | "created_at" | "updated_at" | "updated_by">;

/** Thrown when deleting a credential that contracts still use. */
export class InUseError extends Error {}

const PURPOSE = { payday: "payday_settings.client_secret", verifone: "verifone_credentials.api_key" };

let version = 0;
export const settings_version = () => version;
const changed = () => {
    version++;
};

const demo = { payday: null as PaydaySettingsRecord | null, credentials: [] as CredentialRecord[], contracts: [] as ContractRecord[] };

const by_name = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, "is");

// ---- Payday ---------------------------------------------------------------------------------------

export const get_payday_settings = async (): Promise<PaydaySettingsRecord | null> => {
    if (demo_mode()) return demo.payday;
    return db().paydaySettings.findUnique({ where: { id: "payday" } });
};

export const payday_secret = (s: PaydaySettingsRecord) => decrypt(s.client_secret, PURPOSE.payday);

/** Saves the Payday connection. `client_secret: null` keeps the saved secret. */
export const save_payday_settings = async (
    input: { client_id: string; client_secret: string | null; api_url: string; card_payment_type_id: string | null },
    by: string | null,
) => {
    const existing = await get_payday_settings();
    const client_secret = input.client_secret !== null ? encrypt(input.client_secret, PURPOSE.payday) : existing?.client_secret;
    if (!client_secret) throw new Error("client_secret is required");
    const data = { client_id: input.client_id, client_secret, api_url: input.api_url, card_payment_type_id: input.card_payment_type_id, updated_by: by };

    if (demo_mode()) demo.payday = { ...data, updated_at: new Date() };
    else await db().paydaySettings.upsert({ where: { id: "payday" }, create: { id: "payday", ...data }, update: data });
    changed();
};

export const delete_payday_settings = async () => {
    if (demo_mode()) demo.payday = null;
    else await db().paydaySettings.deleteMany({});
    changed();
};

// ---- Verifone credentials ---------------------------------------------------------------------------

export const list_credentials = async (): Promise<CredentialRecord[]> => {
    if (demo_mode()) return [...demo.credentials].sort(by_name);
    return (await db().verifoneCredential.findMany()).sort(by_name);
};

export const get_credential = async (id: string): Promise<CredentialRecord | null> => {
    if (!is_id(id, "verifone_credential")) return null;
    if (demo_mode()) return demo.credentials.find((c) => c.id === id) ?? null;
    return db().verifoneCredential.findUnique({ where: { id } }).catch(() => null);
};

export const credential_api_key = (c: CredentialRecord) => decrypt(c.api_key, PURPOSE.verifone);

export const create_credential = async (input: CredentialInput, by: string | null): Promise<CredentialRecord> => {
    if (!input.api_key) throw new Error("api_key is required");
    const data = { id: new_id("verifone_credential"), name: input.name, user_id: input.user_id, api_base: input.api_base, api_key: encrypt(input.api_key, PURPOSE.verifone), updated_by: by };
    let created: CredentialRecord;
    if (demo_mode()) {
        const now = new Date();
        created = { ...data, created_at: now, updated_at: now };
        demo.credentials.push(created);
    } else {
        created = await db().verifoneCredential.create({ data });
    }
    changed();
    return created;
};

export const update_credential = async (id: string, input: CredentialInput, by: string | null) => {
    const data = {
        name: input.name,
        user_id: input.user_id,
        api_base: input.api_base,
        ...(input.api_key ? { api_key: encrypt(input.api_key, PURPOSE.verifone) } : {}),
        updated_by: by,
    };
    if (demo_mode()) {
        const c = demo.credentials.find((c) => c.id === id);
        if (c) Object.assign(c, data, { updated_at: new Date() });
    } else {
        await db().verifoneCredential.update({ where: { id }, data });
    }
    changed();
};

export const delete_credential = async (id: string) => {
    const used = (await list_contracts()).some((c) => c.credential_id === id);
    if (used) throw new InUseError();
    if (demo_mode()) demo.credentials = demo.credentials.filter((c) => c.id !== id);
    else await db().verifoneCredential.delete({ where: { id } });
    changed();
};

// ---- Verifone contracts -----------------------------------------------------------------------------

const CURRENCY_ORDER = Object.keys(CURRENCY_EXPONENT) as Currency[];
const in_order = (list: Currency[]) => CURRENCY_ORDER.filter((c) => list.includes(c));

type DbContract = Omit<ContractRecord, "currencies"> & { currencies: { currency: Currency }[] };
const from_db = ({ currencies, ...c }: DbContract): ContractRecord => ({ ...c, currencies: in_order(currencies.map((x) => x.currency)) });

export const list_contracts = async (): Promise<ContractRecord[]> => {
    if (demo_mode()) return [...demo.contracts].sort(by_name);
    return (await db().verifoneContract.findMany({ include: { currencies: true } })).map(from_db).sort(by_name);
};

export const get_contract = async (id: string): Promise<ContractRecord | null> => {
    if (!is_id(id, "verifone_contract")) return null;
    if (demo_mode()) return demo.contracts.find((c) => c.id === id) ?? null;
    const row = await db()
        .verifoneContract.findUnique({ where: { id }, include: { currencies: true } })
        .catch(() => null);
    return row ? from_db(row) : null;
};

/** The contract card payments in `currency` go through, if there is one. */
export const contract_for_currency = async (currency: Currency): Promise<ContractRecord | null> => {
    if (demo_mode()) return demo.contracts.find((c) => c.currencies.includes(currency)) ?? null;
    const row = await db().verifoneContractCurrency.findUnique({ where: { currency }, include: { contract: { include: { currencies: true } } } });
    return row ? from_db(row.contract) : null;
};

/** Currencies that have a contract, and which one: { ISK: "Arctic Tern ISK", ... }. */
export const covered_currencies = async () => {
    const out: Partial<Record<Currency, ContractRecord>> = {};
    for (const c of await list_contracts()) for (const cur of c.currencies) out[cur] = c;
    return out;
};

/** Gives a contract exactly these currencies, taking them from any other contract that had them. */
const set_currencies = async (id: string, currencies: Currency[]) => {
    if (demo_mode()) {
        for (const c of demo.contracts) {
            c.currencies = c.id === id ? in_order(currencies) : c.currencies.filter((x) => !currencies.includes(x));
        }
        return;
    }
    await db().$transaction([
        db().verifoneContractCurrency.deleteMany({ where: { OR: [{ contract_id: id }, { currency: { in: currencies } }] } }),
        db().verifoneContractCurrency.createMany({ data: currencies.map((currency) => ({ currency, contract_id: id })) }),
    ]);
};

export const create_contract = async (input: ContractInput, by: string | null): Promise<ContractRecord> => {
    const { currencies, ...fields } = input;
    const id = new_id("verifone_contract");
    if (demo_mode()) {
        const now = new Date();
        demo.contracts.push({ ...fields, id, currencies: [], updated_by: by, created_at: now, updated_at: now });
    } else {
        await db().verifoneContract.create({ data: { ...fields, id, updated_by: by } });
    }
    await set_currencies(id, currencies);
    changed();
    return (await get_contract(id))!;
};

export const update_contract = async (id: string, input: ContractInput, by: string | null) => {
    const { currencies, ...fields } = input;
    if (demo_mode()) {
        const c = demo.contracts.find((c) => c.id === id);
        if (c) Object.assign(c, fields, { updated_by: by, updated_at: new Date() });
    } else {
        await db().verifoneContract.update({ where: { id }, data: { ...fields, updated_by: by } });
    }
    await set_currencies(id, currencies);
    changed();
};

export const delete_contract = async (id: string) => {
    if (demo_mode()) demo.contracts = demo.contracts.filter((c) => c.id !== id);
    else await db().verifoneContract.delete({ where: { id } });
    changed();
};
