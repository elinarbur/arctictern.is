import type { Principal } from "@/src/api/auth";
import {
    add_update,
    find_open_by_key,
    get_incident,
    INCIDENT_IMPACTS,
    is_active,
    is_closed_state,
    LEVELS,
    list_incidents,
    list_systems,
    snapshot,
    states_for,
    update_incident,
    update_system,
    create_incident,
    type Incident,
    type IncidentKind,
    type IncidentState,
    type Level,
    type SystemRow,
} from "@/src/status/store";
import express, { NextFunction, Request, Response } from "express";

/**
 * The status page over the API, for agents and scripts (mounted at /api/status by src/api/router.ts). Reading
 * needs any API key; changing needs the role status:write. Enums are lower-case here ("outage", "investigating"),
 * systems are named by their slug ("network"), and text is {"is": "…", "en": "…"} or just a string (Icelandic).
 *
 *   GET   /api/status                       overall level, systems, active and upcoming incidents
 *   GET   /api/status/incidents             open incidents and those closed in the last 30 days
 *   GET   /api/status/incidents/:id
 *   POST  /api/status/incidents             open an incident / schedule maintenance:
 *                                            { title, message, kind?: "incident"|"maintenance", impact?: "degraded"|"outage",
 *                                              systems?: ["network"], state?, starts_at?, ends_at?, key? }
 *                                           With a `key` (e.g. an alert's fingerprint) it's idempotent: while an
 *                                           incident with that key is open, posting again adds an update to it
 *                                           (with a closing state, e.g. "resolved", it closes it).
 *   POST  /api/status/incidents/:id/updates { state?, message } (message optional when the state changes)
 *   PATCH /api/status/incidents/:id         { title?, impact?, systems?, starts_at?, ends_at? }
 *   PATCH /api/status/systems/:slug         { manual_level: "degraded"|"outage"|"maintenance"|null }
 */

const router = express.Router();

class BadRequest extends Error {
    constructor(public reason: string) {
        super(reason);
    }
}

const can_write = (req: Request, res: Response, next: NextFunction) => {
    const p: Principal = res.locals.principal;
    if (p.roles.includes("status:write")) return next();
    res.status(403).json({ error: "forbidden", needs: ["status:write"] });
};

/** The JSON body (the API router keeps bodies raw, for signed requests). */
const json = (req: Request): Record<string, unknown> => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    if (!raw.trim()) return {};
    try {
        const v = JSON.parse(raw);
        if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {
        // fall through
    }
    throw new BadRequest("invalid_json");
};

const upper = <T extends string>(v: unknown, allowed: readonly T[], field: string): T | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const u = String(v).toUpperCase().replace(/[\s-]+/g, "_");
    if ((allowed as readonly string[]).includes(u)) return u as T;
    throw new BadRequest(`invalid_${field}`);
};

/** {"is", "en"} or a string (Icelandic). */
const text = (v: unknown, field: string, max: number, required: boolean): { is: string; en: string | null } | undefined => {
    if (v === undefined || v === null || v === "") {
        if (required) throw new BadRequest(`missing_${field}`);
        return undefined;
    }
    const obj = typeof v === "string" ? { is: v } : (v as { is?: unknown; en?: unknown });
    const is = typeof obj.is === "string" ? obj.is.trim().slice(0, max) : "";
    const en = typeof obj.en === "string" && obj.en.trim() ? obj.en.trim().slice(0, max) : null;
    if (!is) throw new BadRequest(`missing_${field}`);
    return { is, en };
};

const time = (v: unknown, field: string): Date | undefined => {
    if (v === undefined || v === null || v === "") return undefined;
    const d = new Date(String(v));
    if (isNaN(+d)) throw new BadRequest(`invalid_${field}`);
    return d;
};

const system_ids = (v: unknown, systems: SystemRow[]): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) throw new BadRequest("invalid_systems");
    return v.map((slug) => {
        const s = systems.find((x) => x.slug === String(slug) || x.id === String(slug));
        if (!s) throw new BadRequest(`unknown_system:${slug}`);
        return s.id;
    });
};

const lower = (s: string | null) => (s ? s.toLowerCase() : null);

/** What the timeline says when a caller only changes the state. */
const STATE_MESSAGES: Record<IncidentState, { is: string; en: string }> = {
    INVESTIGATING: { is: "Verið er að rannsaka málið.", en: "We're investigating." },
    IDENTIFIED: { is: "Orsökin er fundin og unnið er að lagfæringu.", en: "The cause has been found and a fix is being worked on." },
    MONITORING: { is: "Lagfæring er komin; fylgst er með.", en: "A fix is in place and we're monitoring." },
    RESOLVED: { is: "Málið er leyst.", en: "This has been resolved." },
    SCHEDULED: { is: "Viðhald er fyrirhugað.", en: "Maintenance is scheduled." },
    IN_PROGRESS: { is: "Viðhald er hafið.", en: "Maintenance has started." },
    COMPLETED: { is: "Viðhaldi er lokið.", en: "Maintenance is complete." },
};

const out_incident = (i: Incident, systems: SystemRow[]) => ({
    id: i.id,
    kind: lower(i.kind),
    impact: lower(i.impact),
    state: lower(i.state),
    active: is_active(i),
    title: { is: i.title_is, en: i.title_en },
    systems: i.system_ids.map((id) => systems.find((s) => s.id === id)?.slug).filter(Boolean),
    starts_at: i.starts_at.toISOString(),
    ends_at: i.ends_at?.toISOString() ?? null,
    resolved_at: i.resolved_at?.toISOString() ?? null,
    key: i.external_key,
    updates: i.updates.map((u) => ({ state: lower(u.state), message: { is: u.body_is, en: u.body_en }, created_at: u.created_at.toISOString(), created_by: u.created_by })),
});

const who = (res: Response) => `api:${(res.locals.principal as Principal).name}`;

const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err) => (err instanceof BadRequest ? res.status(400).json({ error: "bad_request", reason: err.reason }) : next(err)));

router.get(
    "/",
    h(async (req, res) => {
        const s = await snapshot();
        res.json({
            level: lower(s.level),
            systems: s.systems
                .filter((x) => x.visible)
                .map((x) => ({ slug: x.slug, name: { is: x.name_is, en: x.name_en }, level: lower(x.level), manual_level: lower(x.manual_level) })),
            active: s.active.map((i) => out_incident(i, s.systems)),
            upcoming: s.upcoming.map((i) => out_incident(i, s.systems)),
            updated_at: s.updated_at.toISOString(),
        });
    }),
);

router.get(
    "/incidents",
    h(async (req, res) => {
        const [systems, incidents] = await Promise.all([list_systems(), list_incidents({ closed_since: new Date(Date.now() - 30 * 86_400_000) })]);
        res.json({ incidents: incidents.map((i) => out_incident(i, systems)) });
    }),
);

router.get(
    "/incidents/:id",
    h(async (req, res) => {
        const i = await get_incident(req.params.id as string);
        if (!i) return res.status(404).json({ error: "not_found" });
        res.json(out_incident(i, await list_systems()));
    }),
);

router.post(
    "/incidents",
    can_write,
    h(async (req, res) => {
        const body = json(req);
        const systems = await list_systems();
        const key = typeof body.key === "string" && body.key.trim() ? body.key.trim().slice(0, 200) : null;

        // An open incident with this key: this is an update to it.
        const existing = key ? await find_open_by_key(key) : null;
        if (existing) {
            const state = upper<IncidentState>(body.state, states_for(existing.kind), "state") ?? existing.state;
            const message = text(body.message, "message", 5000, false);
            const ids = system_ids(body.systems, systems);
            const impact = existing.kind === "INCIDENT" ? upper<Level>(body.impact, INCIDENT_IMPACTS, "impact") : undefined;
            if (ids || impact) await update_incident(existing.id, { ...(ids ? { system_ids: ids } : {}), ...(impact ? { impact } : {}) });
            if (message || state !== existing.state) {
                const m = message ?? STATE_MESSAGES[state];
                await add_update(existing, { state, body_is: m.is, body_en: m.en, created_by: who(res) });
            }
            return res.status(200).json({ created: false, incident: out_incident((await get_incident(existing.id))!, systems) });
        }

        const kind = upper<IncidentKind>(body.kind, ["INCIDENT", "MAINTENANCE"], "kind") ?? "INCIDENT";
        const state = upper<IncidentState>(body.state, states_for(kind), "state") ?? states_for(kind)[0];
        // Closing something that isn't open: nothing to do (an agent's "resolved" after the incident was closed by hand).
        if (key && is_closed_state(state)) return res.status(404).json({ error: "not_found", reason: "no_open_incident" });
        const title = text(body.title, "title", 200, true)!;
        const message = text(body.message, "message", 5000, true)!;
        const starts_at = time(body.starts_at, "starts_at") ?? new Date();
        const ends_at = kind === "MAINTENANCE" ? time(body.ends_at, "ends_at") : undefined;
        if (kind === "MAINTENANCE" && !ends_at) throw new BadRequest("missing_ends_at");
        if (ends_at && ends_at <= starts_at) throw new BadRequest("ends_before_start");
        const incident = await create_incident(
            {
                kind,
                impact: kind === "MAINTENANCE" ? "MAINTENANCE" : (upper<Level>(body.impact, INCIDENT_IMPACTS, "impact") ?? "DEGRADED"),
                state,
                title_is: title.is,
                title_en: title.en,
                system_ids: system_ids(body.systems, systems) ?? [],
                starts_at,
                ends_at: ends_at ?? null,
                external_key: key,
                created_by: who(res),
            },
            { body_is: message.is, body_en: message.en, created_by: who(res) },
        );
        res.status(201).json({ created: true, incident: out_incident(incident, systems) });
    }),
);

router.post(
    "/incidents/:id/updates",
    can_write,
    h(async (req, res) => {
        const i = await get_incident(req.params.id as string);
        if (!i) return res.status(404).json({ error: "not_found" });
        const body = json(req);
        const state = upper<IncidentState>(body.state, states_for(i.kind), "state") ?? i.state;
        const message = text(body.message, "message", 5000, state === i.state) ?? STATE_MESSAGES[state];
        await add_update(i, { state, body_is: message.is, body_en: message.en, created_by: who(res) });
        res.status(201).json(out_incident((await get_incident(i.id))!, await list_systems()));
    }),
);

router.patch(
    "/incidents/:id",
    can_write,
    h(async (req, res) => {
        const i = await get_incident(req.params.id as string);
        if (!i) return res.status(404).json({ error: "not_found" });
        const body = json(req);
        const systems = await list_systems();
        const title = text(body.title, "title", 200, false);
        const starts_at = time(body.starts_at, "starts_at");
        const ends_at = i.kind === "MAINTENANCE" ? time(body.ends_at, "ends_at") : undefined;
        if ((ends_at ?? i.ends_at) && (ends_at ?? i.ends_at)! <= (starts_at ?? i.starts_at)) throw new BadRequest("ends_before_start");
        const impact = i.kind === "INCIDENT" ? upper<Level>(body.impact, INCIDENT_IMPACTS, "impact") : undefined;
        const ids = system_ids(body.systems, systems);
        await update_incident(i.id, {
            ...(title ? { title_is: title.is, title_en: title.en } : {}),
            ...(impact ? { impact } : {}),
            ...(ids ? { system_ids: ids } : {}),
            ...(starts_at ? { starts_at } : {}),
            ...(ends_at ? { ends_at } : {}),
        });
        res.json(out_incident((await get_incident(i.id))!, systems));
    }),
);

router.patch(
    "/systems/:slug",
    can_write,
    h(async (req, res) => {
        const systems = await list_systems();
        const s = systems.find((x) => x.slug === req.params.slug);
        if (!s) return res.status(404).json({ error: "not_found" });
        const body = json(req);
        if (!("manual_level" in body)) throw new BadRequest("missing_manual_level");
        const level = upper<Level>(body.manual_level, LEVELS, "manual_level");
        await update_system(s.id, { manual_level: level && level !== "OPERATIONAL" ? level : null });
        res.json({ slug: s.slug, manual_level: lower(level && level !== "OPERATIONAL" ? level : null) });
    }),
);

export const status_api = router;
