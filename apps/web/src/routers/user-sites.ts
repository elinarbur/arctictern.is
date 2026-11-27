import express, { NextFunction, Request, Response } from "express";
import { readFile, stat } from "fs/promises";
import { marked } from "marked";
import path from "path";
import { EXAMPLE_ALERT } from "../server";

/**
 * "User sites": anything under /~<user>/ is rendered from markdown in users/<user>/.
 *
 *   /~kria/              -> users/kria/index.md
 *   /~kria/projects      -> users/kria/projects.md
 *   /~kria/projects/     -> users/kria/projects/index.md
 *   /~kria/img/me.jpg    -> users/kria/img/me.jpg  (images only, see IMAGE)
 *
 * Paths are resolved Apache-style: a file is served without a trailing slash, a
 * directory index with one, and the other form redirects. Keeping the slash right
 * matters because relative links in the markdown resolve against it.
 *
 * Each file may start with a front matter block for the page header:
 *
 *   ---
 *   title: Kría
 *   subtitle: Some text under the title
 *   ---
 */

/** Resolved relative to the working directory, same as views/ and static/. */
const USERS_DIR = path.resolve("users");

/** Every path segment (including the username) must match this; rules out "..", dotfiles, encoded slashes etc. */
const SEGMENT = /^[a-z0-9][a-z0-9_-]*$/i;

/** The last segment may instead be an image file, served as-is from the user's folder. */
const IMAGE = /^[a-z0-9][a-z0-9_.-]*\.(png|jpe?g|gif|webp|avif|svg|ico)$/i;

const is_file = async (p: string) => {
    try {
        return (await stat(p)).isFile();
    } catch {
        return false;
    }
};

/** Minimal front matter: `key: value` lines between --- fences. */
const parse_front_matter = (src: string) => {
    const meta: Record<string, string> = {};
    const match = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!match) {
        return { meta, body: src };
    }

    for (const line of match[1].split(/\r?\n/)) {
        const kv = line.match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
        if (kv) {
            meta[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, "$2");
        }
    }

    return { meta, body: src.slice(match[0].length) };
};

const router = express.Router();

router.use(async (req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || !req.path.startsWith("/~")) {
        return next();
    }

    let segments: string[];
    try {
        segments = req.path.slice(2).split("/").map(decodeURIComponent);
    } catch {
        return next();
    }

    const trailing_slash = segments[segments.length - 1] === "";
    if (trailing_slash) {
        segments.pop();
    }

    if (segments.length === 0) {
        return next();
    }

    const last = segments[segments.length - 1];
    const is_image = !trailing_slash && segments.length > 1 && IMAGE.test(last);
    const dirs = is_image ? segments.slice(0, -1) : segments;

    if (!dirs.every((s) => SEGMENT.test(s))) {
        return next();
    }

    const [user, ...rest] = segments;
    const user_dir = path.join(USERS_DIR, user.toLowerCase());
    const base = path.join(user_dir, ...rest);

    // Belt and braces on top of SEGMENT/IMAGE: never read outside users/<user>/.
    if (base !== user_dir && !base.startsWith(user_dir + path.sep)) {
        return next();
    }

    if (is_image) {
        if (!(await is_file(base))) {
            return next();
        }

        if (/\.svg$/i.test(base)) {
            // SVGs can carry script; if one is opened directly, don't let it run anything.
            res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
        }

        res.setHeader("X-Content-Type-Options", "nosniff");
        return res.sendFile(base, { maxAge: "1h" });
    }

    // The user root is always a directory index; otherwise prefer foo.md, then foo/index.md.
    const as_file = rest.length > 0 && (await is_file(base + ".md")) ? base + ".md" : null;
    const as_index = !as_file && (await is_file(path.join(base, "index.md"))) ? path.join(base, "index.md") : null;

    if (!as_file && !as_index) {
        return next();
    }

    // Fix up the trailing slash, keeping whatever prefix (/en) we were mounted under and the query string.
    const want_slash = !!as_index;
    if (want_slash !== trailing_slash) {
        const query = req.originalUrl.slice(req.originalUrl.split("?")[0].length);
        const target = req.baseUrl + "/~" + segments.join("/") + (want_slash ? "/" : "") + query;
        return res.redirect(301, target);
    }

    const { meta, body } = parse_front_matter(await readFile((as_file ?? as_index)!, "utf8"));

    return res.render("user-site/page", {
        alert: EXAMPLE_ALERT,
        user,
        title: meta.title ?? `~${user}`,
        subtitle: meta.subtitle,
        html_title: meta.html_title ?? meta.title ?? `~${user}`,
        html_description: meta.description,
        content: await marked.parse(body),
    });
});

export const user_sites_router = router;
