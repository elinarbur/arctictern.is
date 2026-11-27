import { checked, h, list, optional, text } from "@/src/portal/forms";
import { portal_component } from "@/src/portal/component";
import {
    add_update,
    build_snapshot,
    create_incident,
    create_system,
    delete_incident,
    delete_system,
    get_incident,
    get_system,
    INCIDENT_IMPACTS,
    is_active,
    is_closed_state,
    is_upcoming,
    LEVELS,
    list_incidents,
    list_systems,
    slug_taken,
    states_for,
    update_incident,
    update_system,
    type IncidentKind,
    type IncidentState,
    type Level,
    type SystemInput,
} from "@/src/status/store";
import express, { Request, Response } from "express";

/**
 * Upplýsingaborð in Bakvinnsla, at /bakvinnsla/upplysingabord: incidents and scheduled maintenance with their
 * timelines, and the systems the public page (/bilanir) lists. See src/status/.
 */

const page = portal_component(
    "status",
    "/upplysingabord",
    [
        { key: "incidents", path: "" },
        { key: "systems", path: "/kerfi" },
    ],
    (t) => t.portal.status.nav,
);

const router = express.Router();
const who = (res: Response): string | null => res.locals.staff?.name ?? null;
type Values = Record<string, string | boolean | string[]>;
type Errors = Record<string, string>;

router.use((req, res, next) => {
    res.locals.status_base = `${res.locals.portal_root}/upplysingabord`;
    next();
});

/** "2026-12-03T14:00" (a datetime-local field, Icelandic time = UTC) <-> Date. */
const parse_time = (v: string): Date | null => {
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(v)) return null;
    const d = new Date(`${v.replace(" ", "T")}:00Z`);
    return isNaN(+d) ? null : d;
};
export const time_value = (d: Date | null) => (d ? d.toISOString().slice(0, 16) : "");

// ---- Incidents --------------------------------------------------------------------------------------

router.get(
    "/",
    page("incidents"),
    h(async (req, res) => {
        const [systems, incidents] = await Promise.all([list_systems(), list_incidents({ closed_since: new Date(Date.now() - 30 * 86_400_000) })]);
        const snap = build_snapshot(systems, incidents);
        res.render("portal/status/index", {
            snapshot: snap,
            active: incidents.filter((i) => is_active(i)),
            upcoming: incidents.filter((i) => is_upcoming(i)).sort((a, b) => +a.starts_at - +b.starts_at),
            // Open but neither active nor upcoming: maintenance whose window passed without being closed.
            stale: incidents.filter((i) => !is_closed_state(i.state) && !is_active(i) && !is_upcoming(i)),
            closed: incidents.filter((i) => is_closed_state(i.state)),
            system_names: Object.fromEntries(systems.map((s) => [s.id, s.name_is])),
        });
    }),
);

const render_new = async (res: Response, values: Values, errors: Errors = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/status/new", { values, errors, systems: await list_systems() });

router.get(
    "/ny",
    page("incidents"),
    h(async (req, res) => {
        const maintenance = req.query.tegund === "vidhald";
        const start = new Date(Math.ceil(Date.now() / 60_000) * 60_000);
        await render_new(res, {
            kind: maintenance ? "MAINTENANCE" : "INCIDENT",
            impact: "DEGRADED",
            state_incident: "INVESTIGATING",
            state_maintenance: "SCHEDULED",
            starts_at: time_value(maintenance ? new Date(start.getTime() + 86_400_000) : start),
            ends_at: maintenance ? time_value(new Date(start.getTime() + 86_400_000 + 2 * 3_600_000)) : "",
            systems: [],
        });
    }),
);

router.post(
    "/",
    page("incidents"),
    h(async (req, res) => {
        const e = res.locals.t.portal.status.errors;
        const kind: IncidentKind = text(req, "kind", 20) === "MAINTENANCE" ? "MAINTENANCE" : "INCIDENT";
        const values: Values = {
            kind,
            impact: text(req, "impact", 20),
            title_is: text(req, "title_is", 200),
            title_en: text(req, "title_en", 200),
            systems: list(req, "systems", 60),
            starts_at: text(req, "starts_at", 20),
            ends_at: text(req, "ends_at", 20),
            state_incident: text(req, "state_incident", 20),
            state_maintenance: text(req, "state_maintenance", 20),
            body_is: text(req, "body_is", 5000),
            body_en: text(req, "body_en", 5000),
        };
        const errors: Errors = {};
        const systems = await list_systems();
        const system_ids = (values.systems as string[]).filter((id) => systems.some((s) => s.id === id));
        const impact: Level = kind === "MAINTENANCE" ? "MAINTENANCE" : (INCIDENT_IMPACTS as readonly string[]).includes(values.impact as string) ? (values.impact as Level) : "DEGRADED";
        const state_field = kind === "INCIDENT" ? "state_incident" : "state_maintenance";
        const state = (states_for(kind) as readonly string[]).includes(values[state_field] as string) ? (values[state_field] as IncidentState) : states_for(kind)[0];
        if (!values.title_is) errors.title_is = e.required;
        if (!values.body_is) errors.body_is = e.required;
        const starts_at = parse_time(values.starts_at as string);
        if (!starts_at) errors.starts_at = e.time;
        const ends_at = kind === "MAINTENANCE" ? parse_time(values.ends_at as string) : null;
        if (kind === "MAINTENANCE" && !ends_at) errors.ends_at = e.time;
        else if (starts_at && ends_at && ends_at <= starts_at) errors.ends_at = e.end_before_start;
        if (Object.keys(errors).length) return render_new(res, values, errors);

        const incident = await create_incident(
            {
                kind,
                impact,
                state,
                title_is: values.title_is as string,
                title_en: optional(values.title_en as string),
                system_ids,
                starts_at: starts_at!,
                ends_at,
                external_key: null,
                created_by: who(res),
            },
            { body_is: values.body_is as string, body_en: optional(values.body_en as string), created_by: who(res) },
        );
        res.redirect(303, res.locals.url(`${res.locals.status_base}/${incident.id}`));
    }),
);

const render_incident = async (req: Request, res: Response, id: string, extra: { errors?: Errors; values?: Values; edit_errors?: Errors } = {}) => {
    const incident = await get_incident(id);
    if (!incident) return false;
    const systems = await list_systems();
    res.status(extra.errors || extra.edit_errors ? 400 : 200).render("portal/status/incident", {
        incident,
        systems,
        states: states_for(incident.kind),
        active: is_active(incident),
        upcoming: is_upcoming(incident),
        values: extra.values ?? { state: incident.state === "SCHEDULED" ? "IN_PROGRESS" : incident.state },
        errors: extra.errors ?? {},
        edit_errors: extra.edit_errors ?? {},
        time_value,
    });
    return true;
};

router.get(
    "/:id",
    page("incidents"),
    h(async (req, res, next) => {
        if (!(await render_incident(req, res, req.params.id as string))) next();
    }),
);

router.post(
    "/:id/uppfaersla",
    page("incidents"),
    h(async (req, res, next) => {
        const incident = await get_incident(req.params.id as string);
        if (!incident) return next();
        const e = res.locals.t.portal.status.errors;
        const values: Values = { state: text(req, "state", 20), body_is: text(req, "body_is", 5000), body_en: text(req, "body_en", 5000) };
        const errors: Errors = {};
        if (!values.body_is) errors.body_is = e.required;
        const state = (states_for(incident.kind) as readonly string[]).includes(values.state as string) ? (values.state as IncidentState) : incident.state;
        if (Object.keys(errors).length) return render_incident(req, res, incident.id, { errors, values });
        await add_update(incident, { state, body_is: values.body_is as string, body_en: optional(values.body_en as string), created_by: who(res) });
        res.redirect(303, res.locals.url(`${res.locals.status_base}/${incident.id}`));
    }),
);

router.post(
    "/:id/breyta",
    page("incidents"),
    h(async (req, res, next) => {
        const incident = await get_incident(req.params.id as string);
        if (!incident) return next();
        const e = res.locals.t.portal.status.errors;
        const systems = await list_systems();
        const title_is = text(req, "title_is", 200);
        const starts_at = parse_time(text(req, "starts_at", 20));
        const ends_at = incident.kind === "MAINTENANCE" ? parse_time(text(req, "ends_at", 20)) : null;
        const errors: Errors = {};
        if (!title_is) errors.title_is = e.required;
        if (!starts_at) errors.starts_at = e.time;
        if (incident.kind === "MAINTENANCE" && !ends_at) errors.ends_at = e.time;
        else if (starts_at && ends_at && ends_at <= starts_at) errors.ends_at = e.end_before_start;
        if (Object.keys(errors).length) return render_incident(req, res, incident.id, { edit_errors: errors });
        const impact = text(req, "impact", 20);
        await update_incident(incident.id, {
            title_is,
            title_en: optional(text(req, "title_en", 200)),
            system_ids: list(req, "systems", 60).filter((id) => systems.some((s) => s.id === id)),
            starts_at: starts_at!,
            ends_at,
            ...(incident.kind === "INCIDENT" && (INCIDENT_IMPACTS as readonly string[]).includes(impact) ? { impact: impact as Level } : {}),
        });
        res.redirect(303, res.locals.url(`${res.locals.status_base}/${incident.id}`));
    }),
);

router.post(
    "/:id/eyda",
    h(async (req, res, next) => {
        const incident = await get_incident(req.params.id as string);
        if (!incident) return next();
        await delete_incident(incident.id);
        res.redirect(303, res.locals.url(res.locals.status_base));
    }),
);

// ---- Systems ----------------------------------------------------------------------------------------

const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;

const system_values = (req: Request): Values => ({
    name_is: text(req, "name_is", 100),
    name_en: text(req, "name_en", 100),
    description_is: text(req, "description_is", 300),
    description_en: text(req, "description_en", 300),
    slug: text(req, "slug", 40).toLowerCase(),
    position: text(req, "position", 6),
    visible: checked(req, "visible"),
    manual_level: text(req, "manual_level", 20),
});

/** Checks a system form; the row to save, or errors. */
const system_input = async (v: Values, e: Record<string, string>, except?: string): Promise<{ input: SystemInput } | { errors: Errors }> => {
    const errors: Errors = {};
    if (!v.name_is) errors.name_is = e.required;
    if (!SLUG.test(v.slug as string)) errors.slug = e.slug;
    else if (await slug_taken(v.slug as string, except)) errors.slug = e.slug_taken;
    if (!/^-?\d{1,5}$/.test(v.position as string)) errors.position = e.position;
    if (Object.keys(errors).length) return { errors };
    return {
        input: {
            name_is: v.name_is as string,
            name_en: (v.name_en as string) || (v.name_is as string),
            description_is: optional(v.description_is as string),
            description_en: optional(v.description_en as string),
            slug: v.slug as string,
            position: Number(v.position),
            visible: v.visible as boolean,
            manual_level: (LEVELS as readonly string[]).includes(v.manual_level as string) && v.manual_level !== "OPERATIONAL" ? (v.manual_level as Level) : null,
        },
    };
};

router.get(
    "/kerfi",
    page("systems"),
    h(async (req, res) => {
        const [systems, incidents] = await Promise.all([list_systems(), list_incidents()]);
        res.render("portal/status/systems", { snapshot: build_snapshot(systems, incidents) });
    }),
);

const render_system = (res: Response, system: { id?: string; level?: Level } | null, values: Values, errors: Errors = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/status/system", { system, values, errors, levels: LEVELS });

router.get(
    "/kerfi/nytt",
    page("systems"),
    h(async (req, res) => {
        const systems = await list_systems();
        render_system(res, null, { position: String((systems.at(-1)?.position ?? 0) + 1), visible: true, manual_level: "" });
    }),
);

router.post(
    "/kerfi",
    page("systems"),
    h(async (req, res) => {
        const values = system_values(req);
        const r = await system_input(values, res.locals.t.portal.status.errors);
        if ("errors" in r) return render_system(res, null, values, r.errors);
        await create_system(r.input);
        res.redirect(303, res.locals.url(`${res.locals.status_base}/kerfi`));
    }),
);

router.get(
    "/kerfi/:id",
    page("systems"),
    h(async (req, res, next) => {
        const s = await get_system(req.params.id as string);
        if (!s) return next();
        render_system(res, s, {
            name_is: s.name_is,
            name_en: s.name_en,
            description_is: s.description_is ?? "",
            description_en: s.description_en ?? "",
            slug: s.slug,
            position: String(s.position),
            visible: s.visible,
            manual_level: s.manual_level ?? "",
        });
    }),
);

router.post(
    "/kerfi/:id",
    page("systems"),
    h(async (req, res, next) => {
        const s = await get_system(req.params.id as string);
        if (!s) return next();
        const values = system_values(req);
        const r = await system_input(values, res.locals.t.portal.status.errors, s.id);
        if ("errors" in r) return render_system(res, s, values, r.errors);
        await update_system(s.id, r.input);
        res.redirect(303, res.locals.url(`${res.locals.status_base}/kerfi`));
    }),
);

router.post(
    "/kerfi/:id/eyda",
    h(async (req, res, next) => {
        const s = await get_system(req.params.id as string);
        if (!s) return next();
        await delete_system(s.id);
        res.redirect(303, res.locals.url(`${res.locals.status_base}/kerfi`));
    }),
);

export const status_component = router;
