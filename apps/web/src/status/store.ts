import { db, is_id, new_id } from "@arctictern/db";
import { demo_mode } from "@/src/payments/store";

/**
 * The public status page (Upplýsingaborð, /bilanir): systems, incidents and scheduled maintenance, and each
 * incident's timeline of updates. Managed in Bakvinnsla (src/portal/status.ts) and over the API
 * (src/api/status.ts). Postgres via Prisma, or in memory in demo mode, seeded with the same systems as the
 * migration.
 *
 * What the page shows is derived, never stored: a system's level is the worst of its manual level and the impact
 * of the active incidents affecting it; the page's overall level is the worst of the visible systems'.
 */

export const LEVELS = ["OPERATIONAL", "MAINTENANCE", "DEGRADED", "OUTAGE"] as const;
export type Level = (typeof LEVELS)[number];
export const worst = (...levels: (Level | null | undefined)[]): Level =>
    levels.reduce<Level>((w, l) => (l && LEVELS.indexOf(l) > LEVELS.indexOf(w) ? l : w), "OPERATIONAL");

export type IncidentKind = "INCIDENT" | "MAINTENANCE";
export const INCIDENT_STATES = ["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"] as const;
export const MAINTENANCE_STATES = ["SCHEDULED", "IN_PROGRESS", "COMPLETED"] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number] | (typeof MAINTENANCE_STATES)[number];
export const states_for = (kind: IncidentKind): readonly IncidentState[] => (kind === "INCIDENT" ? INCIDENT_STATES : MAINTENANCE_STATES);
export const is_closed_state = (s: IncidentState) => s === "RESOLVED" || s === "COMPLETED";
/** Impacts an incident can have; maintenance always has MAINTENANCE. */
export const INCIDENT_IMPACTS = ["DEGRADED", "OUTAGE"] as const;

export type SystemRow = {
    id: string;
    slug: string;
    name_is: string;
    name_en: string;
    description_is: string | null;
    description_en: string | null;
    position: number;
    visible: boolean;
    manual_level: Level | null;
    created_at: Date;
    updated_at: Date;
};

export type UpdateRow = {
    id: string;
    incident_id: string;
    state: IncidentState;
    body_is: string;
    body_en: string | null;
    created_by: string | null;
    created_at: Date;
};

export type IncidentRow = {
    id: string;
    kind: IncidentKind;
    impact: Level;
    state: IncidentState;
    title_is: string;
    title_en: string | null;
    system_ids: string[];
    starts_at: Date;
    ends_at: Date | null;
    resolved_at: Date | null;
    external_key: string | null;
    created_by: string | null;
    created_at: Date;
    updated_at: Date;
};

export type Incident = IncidentRow & { updates: UpdateRow[] };

/**
 * Whether an incident counts right now. Incidents: until resolved. Maintenance: once in progress, or within its
 * window while scheduled; until completed.
 */
export const is_active = (i: IncidentRow, now = new Date()) => {
    if (is_closed_state(i.state)) return false;
    if (i.kind === "INCIDENT" || i.state === "IN_PROGRESS") return true;
    return i.starts_at <= now && (!i.ends_at || now < i.ends_at);
};
export const is_upcoming = (i: IncidentRow, now = new Date()) => i.kind === "MAINTENANCE" && i.state === "SCHEDULED" && i.starts_at > now;

// ---- Demo data --------------------------------------------------------------------------------------

const seed = (): SystemRow[] =>
    (
        [
            ["stsys_01a21dd9c57371e79b1fb1de3542bcaf", "website", "Vefur og vefþjónustur", "Website and web services"],
            ["stsys_01a21dd9c5747169bad34cac5247de30", "hosting", "Hýsing og gagnavistun", "Hosting and data storage"],
            ["stsys_01a21dd9c5757bd4a3ec805c6aafdec9", "network", "Netkerfi", "Networking"],
            ["stsys_01a21dd9c57672db82c9bdb2a45e9236", "phone", "Símkerfi", "Phone systems"],
            ["stsys_01a21dd9c57772ff9abe43230cd50a92", "email", "Tölvupóstur", "Email"],
        ] as const
    ).map(([id, slug, name_is, name_en], i) => ({
        id,
        slug,
        name_is,
        name_en,
        description_is: null,
        description_en: null,
        position: i + 1,
        visible: true,
        manual_level: null,
        created_at: new Date(),
        updated_at: new Date(),
    }));

const demo = { systems: seed(), incidents: [] as IncidentRow[], updates: [] as UpdateRow[] };

/** Bumped on every write; the public pages cache what they read until it changes (see `snapshot`). */
let version = 0;
const changed = () => {
    version++;
};

// ---- Systems ----------------------------------------------------------------------------------------

const by_position = (a: SystemRow, b: SystemRow) => a.position - b.position || a.name_is.localeCompare(b.name_is, "is");

export const list_systems = async (): Promise<SystemRow[]> => {
    const rows = demo_mode() ? demo.systems.map((s) => ({ ...s })) : ((await db().statusSystem.findMany()) as SystemRow[]);
    return rows.sort(by_position);
};

export const get_system = async (id: string): Promise<SystemRow | null> => {
    if (!is_id(id, "status_system")) return null;
    if (demo_mode()) return demo.systems.find((s) => s.id === id) ?? null;
    return (await db().statusSystem.findUnique({ where: { id } })) as SystemRow | null;
};

export type SystemInput = Pick<SystemRow, "slug" | "name_is" | "name_en" | "description_is" | "description_en" | "position" | "visible" | "manual_level">;

export const create_system = async (data: SystemInput): Promise<SystemRow> => {
    changed();
    const row = { id: new_id("status_system"), ...data };
    if (demo_mode()) {
        const created = { ...row, created_at: new Date(), updated_at: new Date() };
        demo.systems.push(created);
        return created;
    }
    return (await db().statusSystem.create({ data: row })) as SystemRow;
};

export const update_system = async (id: string, data: Partial<SystemInput>) => {
    changed();
    if (demo_mode()) {
        const s = demo.systems.find((s) => s.id === id);
        if (s) Object.assign(s, data, { updated_at: new Date() });
        return;
    }
    await db().statusSystem.update({ where: { id }, data });
};

/** Deletes a system and takes it off incidents (their history stays). */
export const delete_system = async (id: string) => {
    changed();
    if (demo_mode()) {
        demo.systems = demo.systems.filter((s) => s.id !== id);
        for (const i of demo.incidents) i.system_ids = i.system_ids.filter((x) => x !== id);
        return;
    }
    const affected = await db().statusIncident.findMany({ where: { system_ids: { has: id } }, select: { id: true, system_ids: true } });
    await db().$transaction([
        ...affected.map((i) => db().statusIncident.update({ where: { id: i.id }, data: { system_ids: i.system_ids.filter((x) => x !== id) } })),
        db().statusSystem.delete({ where: { id } }),
    ]);
};

export const slug_taken = async (slug: string, except?: string) => (await list_systems()).some((s) => s.slug === slug && s.id !== except);

// ---- Incidents --------------------------------------------------------------------------------------

const with_updates = (rows: IncidentRow[], updates: UpdateRow[]): Incident[] =>
    rows.map((i) => ({
        ...i,
        updates: updates.filter((u) => u.incident_id === i.id).sort((a, b) => +b.created_at - +a.created_at),
    }));

/** Incidents, newest first: everything open, plus closed ones that ended after `closed_since`. */
export const list_incidents = async (opts: { closed_since?: Date } = {}): Promise<Incident[]> => {
    const since = opts.closed_since ?? new Date(0);
    let rows: IncidentRow[];
    let updates: UpdateRow[];
    if (demo_mode()) {
        rows = demo.incidents.filter((i) => !i.resolved_at || i.resolved_at >= since).map((i) => ({ ...i }));
        updates = demo.updates;
    } else {
        rows = (await db().statusIncident.findMany({ where: { OR: [{ resolved_at: null }, { resolved_at: { gte: since } }] } })) as IncidentRow[];
        updates = rows.length ? ((await db().statusUpdate.findMany({ where: { incident_id: { in: rows.map((r) => r.id) } } })) as UpdateRow[]) : [];
    }
    return with_updates(rows, updates).sort((a, b) => +b.starts_at - +a.starts_at);
};

export const get_incident = async (id: string): Promise<Incident | null> => {
    if (!is_id(id, "status_incident")) return null;
    if (demo_mode()) {
        const row = demo.incidents.find((i) => i.id === id);
        return row ? with_updates([{ ...row }], demo.updates)[0] : null;
    }
    const row = (await db().statusIncident.findUnique({ where: { id } })) as IncidentRow | null;
    if (!row) return null;
    return with_updates([row], (await db().statusUpdate.findMany({ where: { incident_id: id } })) as UpdateRow[])[0];
};

/** The open incident an API caller made with this key, if any. */
export const find_open_by_key = async (external_key: string): Promise<Incident | null> => {
    const open = (await list_incidents()).filter((i) => !is_closed_state(i.state) && i.external_key === external_key);
    return open[0] ?? null;
};

export type NewIncident = Pick<IncidentRow, "kind" | "impact" | "state" | "title_is" | "title_en" | "system_ids" | "starts_at" | "ends_at" | "external_key" | "created_by">;
export type NewUpdate = { state: IncidentState; body_is: string; body_en: string | null; created_by: string | null };

/** Opens an incident (or schedules maintenance) with its first update. */
export const create_incident = async (data: NewIncident, first: Omit<NewUpdate, "state">): Promise<Incident> => {
    changed();
    const id = new_id("status_incident");
    const now = new Date();
    const resolved_at = is_closed_state(data.state) ? now : null;
    const update = { id: new_id("status_update"), incident_id: id, state: data.state, ...first };
    if (demo_mode()) {
        demo.incidents.push({ id, ...data, resolved_at, created_at: now, updated_at: now });
        demo.updates.push({ ...update, created_at: now });
    } else {
        await db().$transaction([db().statusIncident.create({ data: { id, ...data, resolved_at } }), db().statusUpdate.create({ data: update })]);
    }
    return (await get_incident(id))!;
};

/** A timeline entry, which also moves the incident to its state (closing it sets resolved_at). */
export const add_update = async (incident: IncidentRow, u: NewUpdate): Promise<void> => {
    changed();
    const now = new Date();
    const resolved_at = is_closed_state(u.state) ? (incident.resolved_at ?? now) : null;
    const update = { id: new_id("status_update"), incident_id: incident.id, ...u };
    if (demo_mode()) {
        demo.updates.push({ ...update, created_at: now });
        const i = demo.incidents.find((i) => i.id === incident.id);
        if (i) Object.assign(i, { state: u.state, resolved_at, updated_at: now });
        return;
    }
    await db().$transaction([
        db().statusUpdate.create({ data: update }),
        db().statusIncident.update({ where: { id: incident.id }, data: { state: u.state, resolved_at } }),
    ]);
};

export type IncidentChanges = Partial<Pick<IncidentRow, "impact" | "title_is" | "title_en" | "system_ids" | "starts_at" | "ends_at">>;

export const update_incident = async (id: string, data: IncidentChanges) => {
    changed();
    if (demo_mode()) {
        const i = demo.incidents.find((i) => i.id === id);
        if (i) Object.assign(i, data, { updated_at: new Date() });
        return;
    }
    await db().statusIncident.update({ where: { id }, data });
};

/** For mistakes: gone from the page and its history (updates too). */
export const delete_incident = async (id: string) => {
    changed();
    if (demo_mode()) {
        demo.incidents = demo.incidents.filter((i) => i.id !== id);
        demo.updates = demo.updates.filter((u) => u.incident_id !== id);
        return;
    }
    await db().statusIncident.delete({ where: { id } });
};

// ---- What the page shows ----------------------------------------------------------------------------

export type SystemStatus = SystemRow & { level: Level; incident_ids: string[] };

export type Snapshot = {
    level: Level;
    systems: SystemStatus[];
    active: Incident[];
    upcoming: Incident[];
    /** Closed within the history window, newest first. */
    history: Incident[];
    updated_at: Date;
};

export const HISTORY_DAYS = 14;

export const build_snapshot = (systems: SystemRow[], incidents: Incident[], now = new Date()): Snapshot => {
    const active = incidents.filter((i) => is_active(i, now));
    const upcoming = incidents.filter((i) => is_upcoming(i, now)).sort((a, b) => +a.starts_at - +b.starts_at);
    const statuses = systems.map((s) => {
        const hits = active.filter((i) => i.system_ids.includes(s.id));
        return { ...s, level: worst(s.manual_level, ...hits.map((i) => i.impact)), incident_ids: hits.map((i) => i.id) };
    });
    const visible = statuses.filter((s) => s.visible);
    // An active incident without (visible) systems still counts for the page as a whole.
    const loose = active.filter((i) => !i.system_ids.some((id) => visible.some((s) => s.id === id)));
    const times = [...systems.map((s) => s.updated_at), ...incidents.flatMap((i) => [i.updated_at, ...i.updates.map((u) => u.created_at)])];
    return {
        level: worst(...visible.map((s) => s.level), ...loose.map((i) => i.impact)),
        systems: statuses,
        active: active.sort((a, b) => LEVELS.indexOf(b.impact) - LEVELS.indexOf(a.impact) || +b.starts_at - +a.starts_at),
        upcoming,
        history: incidents.filter((i) => is_closed_state(i.state)).sort((a, b) => +(b.resolved_at ?? b.updated_at) - +(a.resolved_at ?? a.updated_at)),
        updated_at: times.length ? new Date(Math.max(...times.map(Number))) : now,
    };
};

let cache: { version: number; at: number; snapshot: Snapshot } | null = null;

/**
 * What the status page and the banner on every public page show. Cached until something changes here, and for
 * at most 30 s (maintenance windows open and close by the clock; other instances may have written).
 */
export const snapshot = async (): Promise<Snapshot> => {
    if (cache && cache.version === version && Date.now() - cache.at < 30_000) return cache.snapshot;
    const [systems, incidents] = await Promise.all([
        list_systems(),
        list_incidents({ closed_since: new Date(Date.now() - HISTORY_DAYS * 86_400_000) }),
    ]);
    const s = build_snapshot(systems, incidents);
    cache = { version, at: Date.now(), snapshot: s };
    return s;
};

/**
 * The banner at the top of public pages: the most severe active incident, else maintenance starting within a
 * day. Null when all is well.
 */
export const banner = (s: Snapshot, now = new Date()): { incident: Incident; upcoming: boolean } | null => {
    if (s.active.length) return { incident: s.active[0], upcoming: false };
    const soon = s.upcoming.find((i) => +i.starts_at - +now < 86_400_000);
    return soon ? { incident: soon, upcoming: true } : null;
};
