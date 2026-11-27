import { billing_demo } from "@/src/billing/demo";
import type { ContactInput, ContactRecord, CustomerInput, CustomerRecord, LinkRecord } from "@/src/billing/types";
import { db, is_id, new_id } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";

/**
 * Customers and contacts. Postgres via Prisma, or the in-memory sample data in demo mode (src/billing/demo.ts).
 * Customers form a tree through parent_id (subsidiaries); contacts connect to any number of customers.
 */

/** Thrown when a kennitala is already used by another customer. */
export class DuplicateKennitalaError extends Error {}

const is_unique_violation = (err: unknown) => (err as { code?: string })?.code === "P2002";

const by_name = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, "is");

/** Lower-case, accent-folded text for searching ("Guðrún" matches "gudrun", "þór" matches "thor"). */
export const fold = (s: string) =>
    s
        .toLowerCase()
        .replace(/þ/g, "th")
        .replace(/æ/g, "ae")
        .replace(/ð/g, "d")
        .replace(/ö/g, "o")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "");

const matches = (q: string, ...fields: (string | null | undefined)[]) => {
    const needle = fold(q.replace(/-/g, ""));
    return fields.some((f) => f && fold(f.replace(/-/g, "")).includes(needle));
};

// ---- Customers ------------------------------------------------------------------------------------

export const list_customers = async (): Promise<CustomerRecord[]> => {
    if (demo_mode()) return [...billing_demo().customers].sort(by_name);
    const rows = await db().customer.findMany({ orderBy: { name: "asc" } });
    return rows.sort(by_name);
};

export const search_customers = (customers: CustomerRecord[], q: string) =>
    q ? customers.filter((c) => matches(q, c.name, c.kennitala, c.email, c.city, String(c.number), c.vat_number)) : customers;

export const get_customer = async (id: string): Promise<CustomerRecord | null> => {
    if (!is_id(id, "customer")) return null;
    if (demo_mode()) return billing_demo().customers.find((c) => c.id === id) ?? null;
    return db().customer.findUnique({ where: { id } }).catch(() => null);
};

/**
 * Ids of a customer and everything below it (subsidiaries, their subsidiaries, ...). Used to stop a customer
 * being made a subsidiary of its own subsidiary, and to show a group's invoices together.
 */
export const descendant_ids = (customers: Pick<CustomerRecord, "id" | "parent_id">[], id: string) => {
    const out = new Set([id]);
    let grew = true;
    while (grew) {
        grew = false;
        for (const c of customers) {
            if (c.parent_id && out.has(c.parent_id) && !out.has(c.id)) {
                out.add(c.id);
                grew = true;
            }
        }
    }
    return out;
};

/** Parent, grandparent, ... from the top down (for breadcrumbs). */
export const ancestors = (customers: CustomerRecord[], customer: CustomerRecord) => {
    const by_id = new Map(customers.map((c) => [c.id, c]));
    const out: CustomerRecord[] = [];
    let p = customer.parent_id ? by_id.get(customer.parent_id) : undefined;
    while (p && !out.includes(p) && p.id !== customer.id) {
        out.unshift(p);
        p = p.parent_id ? by_id.get(p.parent_id) : undefined;
    }
    return out;
};

/** Customers in tree order with their depth: each parent followed by its subsidiaries. */
export const as_tree = (customers: CustomerRecord[]) => {
    const ids = new Set(customers.map((c) => c.id));
    const children = new Map<string | null, CustomerRecord[]>();
    for (const c of customers) {
        // A parent that's filtered out (e.g. archived) doesn't hide its subsidiaries; they show at the top level.
        const key = c.parent_id && ids.has(c.parent_id) ? c.parent_id : null;
        children.set(key, [...(children.get(key) ?? []), c]);
    }
    const out: { customer: CustomerRecord; depth: number }[] = [];
    const walk = (parent: string | null, depth: number) => {
        for (const c of (children.get(parent) ?? []).sort(by_name)) {
            out.push({ customer: c, depth });
            walk(c.id, depth + 1);
        }
    };
    walk(null, 0);
    return out;
};

export const create_customer = async (input: CustomerInput): Promise<CustomerRecord> => {
    if (demo_mode()) {
        const data = billing_demo();
        if (input.kennitala && data.customers.some((c) => c.kennitala === input.kennitala)) throw new DuplicateKennitalaError();
        const now = new Date();
        const customer: CustomerRecord = {
            ...input,
            id: new_id("customer"),
            number: data.next_customer_number++,
            archived_at: null,
            payday_id: null,
            payday_synced_at: null,
            created_at: now,
            updated_at: now,
        };
        data.customers.push(customer);
        return customer;
    }
    try {
        return await db().customer.create({ data: { id: new_id("customer"), ...input } });
    } catch (err) {
        if (is_unique_violation(err)) throw new DuplicateKennitalaError();
        throw err;
    }
};

export const update_customer = async (id: string, input: Partial<CustomerInput> & { payday_id?: string | null; payday_synced_at?: Date | null }) => {
    if (demo_mode()) {
        const data = billing_demo();
        if (input.kennitala && data.customers.some((c) => c.kennitala === input.kennitala && c.id !== id)) throw new DuplicateKennitalaError();
        const c = data.customers.find((c) => c.id === id);
        if (c) Object.assign(c, input, { updated_at: new Date() });
        return;
    }
    try {
        await db().customer.update({ where: { id }, data: input });
    } catch (err) {
        if (is_unique_violation(err)) throw new DuplicateKennitalaError();
        throw err;
    }
};

export const set_archived = async (id: string, archived: boolean) => {
    const archived_at = archived ? new Date() : null;
    if (demo_mode()) {
        const c = billing_demo().customers.find((c) => c.id === id);
        if (c) c.archived_at = archived_at;
        return;
    }
    await db().customer.update({ where: { id }, data: { archived_at } });
};

/** Deletes a customer that has never been invoiced. Subsidiaries move up to the top level. Returns false if it has invoices. */
export const delete_customer = async (id: string) => {
    if (demo_mode()) {
        const data = billing_demo();
        if (data.invoices.some((i) => i.customer_id === id || i.payor_id === id)) return false;
        data.customers = data.customers.filter((c) => c.id !== id);
        for (const c of data.customers) if (c.parent_id === id) c.parent_id = null;
        data.links = data.links.filter((l) => l.customer_id !== id);
        return true;
    }
    const used = await db().invoice.count({ where: { OR: [{ customer_id: id }, { payor_id: id }] } });
    if (used) return false;
    await db().customer.delete({ where: { id } });
    return true;
};

// ---- Contacts -------------------------------------------------------------------------------------

export const list_contacts = async (): Promise<ContactRecord[]> => {
    if (demo_mode()) return [...billing_demo().contacts].sort(by_name);
    const rows = await db().contact.findMany();
    return rows.sort(by_name);
};

export const search_contacts = (contacts: ContactRecord[], q: string) =>
    q ? contacts.filter((c) => matches(q, c.name, c.email, c.phone, c.title)) : contacts;

export const get_contact = async (id: string): Promise<ContactRecord | null> => {
    if (!is_id(id, "contact")) return null;
    if (demo_mode()) return billing_demo().contacts.find((c) => c.id === id) ?? null;
    return db().contact.findUnique({ where: { id } }).catch(() => null);
};

export const create_contact = async (input: ContactInput): Promise<ContactRecord> => {
    if (demo_mode()) {
        const now = new Date();
        const contact: ContactRecord = { ...input, id: new_id("contact"), created_at: now, updated_at: now };
        billing_demo().contacts.push(contact);
        return contact;
    }
    return db().contact.create({ data: { id: new_id("contact"), ...input } });
};

export const update_contact = async (id: string, input: ContactInput) => {
    if (demo_mode()) {
        const c = billing_demo().contacts.find((c) => c.id === id);
        if (c) Object.assign(c, input, { updated_at: new Date() });
        return;
    }
    await db().contact.update({ where: { id }, data: input });
};

export const delete_contact = async (id: string) => {
    if (demo_mode()) {
        const data = billing_demo();
        data.contacts = data.contacts.filter((c) => c.id !== id);
        data.links = data.links.filter((l) => l.contact_id !== id);
        return;
    }
    await db().contact.delete({ where: { id } });
};

// ---- Customer <-> contact ---------------------------------------------------------------------------

export const list_links = async (filter: { customer_id?: string; contact_id?: string } = {}): Promise<LinkRecord[]> => {
    if (demo_mode()) {
        return billing_demo().links.filter(
            (l) => (!filter.customer_id || l.customer_id === filter.customer_id) && (!filter.contact_id || l.contact_id === filter.contact_id),
        );
    }
    return db().customerContact.findMany({ where: filter, orderBy: { created_at: "asc" } });
};

/** Connects a contact to a customer, or updates the role and billing flag if they already are. */
export const link_contact = async (customer_id: string, contact_id: string, role: string | null, billing: boolean) => {
    if (demo_mode()) {
        const data = billing_demo();
        const existing = data.links.find((l) => l.customer_id === customer_id && l.contact_id === contact_id);
        if (existing) Object.assign(existing, { role, billing });
        else data.links.push({ customer_id, contact_id, role, billing, created_at: new Date() });
        return;
    }
    await db().customerContact.upsert({
        where: { customer_id_contact_id: { customer_id, contact_id } },
        create: { customer_id, contact_id, role, billing },
        update: { role, billing },
    });
};

export const unlink_contact = async (customer_id: string, contact_id: string) => {
    if (demo_mode()) {
        const data = billing_demo();
        data.links = data.links.filter((l) => !(l.customer_id === customer_id && l.contact_id === contact_id));
        return;
    }
    await db().customerContact.deleteMany({ where: { customer_id, contact_id } });
};
