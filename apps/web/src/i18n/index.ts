import type { NextFunction, Request, Response } from "express";
import { en } from "./en";
import { is, type Dictionary } from "./is";

export const LOCALES = ["is", "en"] as const;
export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "is";

export const LOCALE_INFO: Record<Locale, { name: string; flag: string }> = {
    is: { name: "Íslenska", flag: "🇮🇸" },
    en: { name: "English", flag: "🇬🇧" },
};

const DICTIONARIES: Record<Locale, Dictionary> = { is, en };

/** Paths with their own English address, without the /en prefix. */
const ENGLISH_PATHS: Record<string, string> = { "/leyndarmal": "/secret" };

/**
 * Prefix a site-relative path with the locale segment, e.g. ("/thjonusta", "en") -> "/en/thjonusta".
 * A path in ENGLISH_PATHS gets its English address, e.g. ("/leyndarmal/abc", "en") -> "/secret/abc".
 */
export const localize_path = (path: string, locale: Locale): string => {
    if (locale === DEFAULT_LOCALE) {
        return path;
    }

    for (const [from, to] of Object.entries(ENGLISH_PATHS)) {
        if (path === from || path.startsWith(`${from}/`)) return to + path.slice(from.length);
    }

    return path === "/" ? `/${locale}` : `/${locale}${path}`;
};

/**
 * Exposes to views:
 *   lang         – current locale code
 *   t            – the dictionary for the current locale
 *   url(path)    – locale-aware link builder
 *   page_path    – the current path without the locale prefix
 *   alternates   – [{ locale, name, flag, href, current }] for the language switcher / hreflang
 */
export const with_locale = (locale: Locale) => (req: Request, res: Response, next: NextFunction) => {
    // Mounted at "/en" (or "/"), so req.path here is already stripped of the locale prefix.
    const page_path = req.path;

    res.locals.lang = locale;
    res.locals.t = DICTIONARIES[locale];
    res.locals.url = (path: string) => localize_path(path, locale);
    res.locals.page_path = page_path;
    res.locals.alternates = LOCALES.map((l) => ({
        locale: l,
        ...LOCALE_INFO[l],
        href: localize_path(page_path, l),
        current: l === locale,
    }));

    next();
};

/** For routers mounted below the locale (e.g. at "/senda"): the page's path without the locale, for links and hreflang. */
export const set_page_path = (res: Response, page_path: string) => {
    const locale = res.locals.lang as Locale;
    res.locals.page_path = page_path;
    res.locals.alternates = LOCALES.map((l) => ({ locale: l, ...LOCALE_INFO[l], href: localize_path(page_path, l), current: l === locale }));
};
