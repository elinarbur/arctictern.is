/**
 * Path patterns for access rules (Aðgangsstýring), Cloudflare-style:
 *
 *   /um-okkur        that page, exactly (a trailing slash makes no difference)
 *   /skjol/*         everything under /skjol, and /skjol itself
 *   /*.md            every path ending in .md, at any depth ("*" matches "/" too)
 *   /*               everything
 *   /~kria/*.pdf     "*" can be anywhere, as often as needed
 *
 * Matching is case-insensitive (so are the site's routes) and done on a normalised path, so that a request can't
 * slip past a rule by spelling the same page differently: percent-escapes decoded, "//" collapsed, "." and ".."
 * resolved, the trailing slash dropped. A pattern without the "/en" prefix also matches the English version of the
 * page (/en/um-okkur); a pattern starting with "/en/" only matches English pages.
 */

export const MAX_PATTERN = 300;

/** Why a pattern isn't accepted, or null. */
export const pattern_error = (pattern: string): "start" | "length" | "chars" | null => {
    if (!pattern.startsWith("/")) return "start";
    if (pattern.length > MAX_PATTERN) return "length";
    if (/[\s?#]/.test(pattern)) return "chars";
    return null;
};

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/** A pattern as a RegExp over normalised paths. */
export const compile = (pattern: string): RegExp => {
    const p = normalize_pattern(pattern);
    // "/x/*" also covers "/x" (the directory's own page), "/*" also covers "/".
    if (p.endsWith("/*")) {
        const head = p.slice(0, -2);
        return new RegExp(`^${head.split("*").map(escape).join(".*")}(?:/.*)?$`, "i");
    }
    return new RegExp(`^${p.split("*").map(escape).join(".*")}$`, "i");
};

/** "**" is the same as "*"; trailing slash dropped like on paths (except "/" itself). */
const normalize_pattern = (pattern: string) => {
    let p = pattern.trim().replace(/\*{2,}/g, "*").replace(/\/{2,}/g, "/");
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    return p;
};

/**
 * A request path the way rules see it. Percent-escapes are decoded segment by segment (an escaped "/" stays
 * inside its segment, as Express routes it); an undecodable segment is kept as it is.
 */
export const normalize_path = (raw: string): string => {
    const out: string[] = [];
    for (const segment of raw.split("/")) {
        let s = segment;
        try {
            s = decodeURIComponent(segment);
        } catch {
            // keep it raw
        }
        if (s === "" || s === ".") continue;
        if (s === "..") {
            out.pop();
            continue;
        }
        out.push(s);
    }
    return "/" + out.join("/");
};

/** The paths a rule is tried against: the path, and for /en/… pages also the same path without the locale. */
export const candidates = (path: string): string[] => {
    const lower = path.toLowerCase();
    if (lower === "/en") return [path, "/"];
    if (lower.startsWith("/en/")) return [path, path.slice(3)];
    return [path];
};

/** Paths the rules never apply to: they have their own authentication, or must stay reachable. */
export const BUILT_IN_EXEMPT = [
    { pattern: "/bakvinnsla/*", why: "portal" },
    { pattern: "/api/*", why: "api" },
    { pattern: "/hook/*", why: "hook" },
    { pattern: "/senda/*", why: "upload" },
    { pattern: "/leyndarmal/*", why: "secret" },
    { pattern: "/secret/*", why: "secret" },
    { pattern: "/public/static/*", why: "static" },
    { pattern: "/health", why: "health" },
] as const;

const EXEMPT = BUILT_IN_EXEMPT.map((e) => ({ ...e, re: compile(e.pattern) }));

/** Why a (normalised) path is exempt, or null if the rules apply to it. */
export const exempt_reason = (path: string) => EXEMPT.find((e) => candidates(path).some((p) => e.re.test(p)))?.why ?? null;

export const is_exempt = (path: string) => exempt_reason(path) !== null;
