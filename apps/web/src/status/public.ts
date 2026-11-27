import { banner, HISTORY_DAYS, snapshot, type Incident, type Snapshot } from "@/src/status/store";
import type { NextFunction, Request, Response } from "express";

/**
 * The public side of the status page: the banner on every public page (views/partials/alert.ejs) and the page
 * itself at /bilanir (views/content/status.ejs).
 */

/** Sets `alert` (the banner) for public pages. Never fails a page: no banner if the status can't be read. */
export const status_banner = async (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith("/bakvinnsla")) return next();
    try {
        res.locals.alert = banner(await snapshot());
    } catch (err) {
        console.error("[status] banner:", err);
        res.locals.alert = null;
    }
    next();
};

/** Formatting for the status page, in the page's language, Icelandic time. */
const formats = (lang: string) => {
    const locale = lang === "is" ? "is-IS" : "en-GB";
    const tz = "Atlantic/Reykjavik";
    const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { ...o, timeZone: tz });
    const day_time = f({ day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    const time = f({ hour: "2-digit", minute: "2-digit" });
    const long = f({ dateStyle: "long", timeStyle: "short" });
    const same_day = (a: Date, b: Date) => f({ dateStyle: "short" }).format(a) === f({ dateStyle: "short" }).format(b);
    return {
        when: (d: Date) => day_time.format(d),
        long: (d: Date) => long.format(d),
        /** "3. des., 14:00 – 16:00", or across days "3. des., 22:00 – 4. des., 02:00". */
        range: (a: Date, b: Date | null) => (!b ? day_time.format(a) : `${day_time.format(a)} – ${same_day(a, b) ? time.format(b) : day_time.format(b)}`),
        /** "2 klst. 15 mín." */
        duration: (a: Date, b: Date) => {
            const m = Math.max(1, Math.round((+b - +a) / 60_000));
            const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), min = m % 60;
            const u = lang === "is" ? { d: "d.", h: "klst.", m: "mín." } : { d: "d", h: "h", m: "min" };
            return [d && `${d} ${u.d}`, h && `${h} ${u.h}`, !d && min && `${min} ${u.m}`].filter(Boolean).join(" ");
        },
    };
};

/** Text in the page's language, falling back to Icelandic. */
export const localized = (lang: string, is: string, en: string | null) => (lang === "en" && en ? en : is);

export const status_page = async (req: Request, res: Response) => {
    const lang: string = res.locals.lang;
    let s: Snapshot;
    try {
        s = await snapshot();
    } catch (err) {
        console.error("[status] page:", err);
        return res.status(503).render("content/status", { status: null, fmt: formats(lang), history_days: HISTORY_DAYS, system_name: () => "", title: () => "", body: () => "" });
    }
    const names = new Map(s.systems.map((x) => [x.id, localized(lang, x.name_is, x.name_en)]));
    res.render("content/status", {
        status: s,
        fmt: formats(lang),
        history_days: HISTORY_DAYS,
        system_name: (id: string) => names.get(id) ?? "",
        title: (i: Incident) => localized(lang, i.title_is, i.title_en),
        body: (u: { body_is: string; body_en: string | null }) => localized(lang, u.body_is, u.body_en),
    });
};
