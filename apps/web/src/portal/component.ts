import type { Dictionary } from "@/src/i18n/is";
import type { NextFunction, Request, Response } from "express";

type Sections = Dictionary["portal"]["sections"];

/**
 * Sets up the top bar and sub-navigation for one portal component.
 *
 *   const page = portal_component("payments", "/greidslur", [{ key: "overview", path: "" }, ...], (t) => t.portal.payments.nav);
 *   router.get("/", page("overview"), handler);
 */
export const portal_component =
    <K extends string>(
        key: keyof Sections,
        path: string,
        nav: readonly { key: K; path: string }[],
        labels: (t: Dictionary) => Record<K, string>,
    ) =>
    (active: K) =>
    (req: Request, res: Response, next: NextFunction) => {
        const base = `${res.locals.portal_root}${path}`;
        const names = labels(res.locals.t);

        res.locals.current_component = key;
        res.locals.component_home = res.locals.url(base);
        res.locals.component_base = base;
        res.locals.subnav = nav.map((item) => ({
            label: names[item.key],
            href: res.locals.url(base + item.path),
            active: item.key === active,
        }));
        next();
    };
