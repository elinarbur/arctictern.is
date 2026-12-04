import { deploy_env } from "@/src/portal/auth/deploy-env";
import { count, incr } from "@/src/kv";
import { verify_password } from "@/src/settings/passwords";
import { sign } from "@/src/settings/secrets";
import { timingSafeEqual } from "crypto";
import type { Request, Response } from "express";

/**
 * Passwords on upload and secret links. A browser types the password once and gets a cookie for that link
 * (signed, and tied to the password hash, so changing the password logs everyone out); curl sends it with basic
 * auth (`curl -u :password`, any username). Wrong passwords are throttled per link and address.
 */

type Locked = { id: string; password_hash: string | null };

const COOKIE_DAYS = 1;

const cookie_name = (link: Locked) => `lk_${link.id.slice(-12)}`;
const cookie_value = (link: Locked) => sign(`${link.id}\n${link.password_hash}`, "link_unlock");

const read_cookie = (req: Request, name: string) => {
    for (const part of (req.headers.cookie ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
    }
    return null;
};

const same = (a: string, b: string) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
};

/** The password from "Authorization: Basic …" (username ignored), if any. */
const basic_password = (req: Request) => {
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(req.headers.authorization ?? "");
    if (!m) return null;
    const text = Buffer.from(m[1], "base64").toString("utf8");
    const i = text.indexOf(":");
    return i < 0 ? null : text.slice(i + 1);
};

// ---- Throttling -------------------------------------------------------------------------------------

/** Per link and address, in Redis (src/kv.ts), so every instance counts together. */
const WINDOW_MS = 15 * 60_000;
const MAX_TRIES = 10;
const try_key = (link: Locked, req: Request) => `link_pw:${link.id}:${req.ip}`;

export const throttled = async (link: Locked, req: Request) => (await count(try_key(link, req))) >= MAX_TRIES;

const count_try = (link: Locked, req: Request) => incr(try_key(link, req), WINDOW_MS);

// ---- Checks -----------------------------------------------------------------------------------------

/**
 * Whether the request may use the link: no password, a valid cookie, or the right password over basic auth.
 * "wrong" when a password was given and it isn't right (counted), "throttled" when there have been too many.
 */
export const unlocked = async (req: Request, link: Locked): Promise<true | "missing" | "wrong" | "throttled"> => {
    if (!link.password_hash) return true;
    const cookie = read_cookie(req, cookie_name(link));
    if (cookie && same(cookie, cookie_value(link))) return true;
    const given = basic_password(req);
    if (given === null) return "missing";
    return check_password(req, link, given);
};

/** Checks a typed password (counted when wrong). */
export const check_password = async (req: Request, link: Locked, given: string): Promise<true | "wrong" | "throttled"> => {
    if (await throttled(link, req)) return "throttled";
    if (await verify_password(given, link.password_hash)) return true;
    await count_try(link, req);
    return "wrong";
};

/** After the right password in the browser: the cookie that keeps the link open for a day. */
export const set_unlock_cookie = (res: Response, link: Locked) => {
    res.cookie(cookie_name(link), cookie_value(link), {
        httpOnly: true,
        sameSite: "lax",
        secure: deploy_env() === "production",
        maxAge: COOKIE_DAYS * 86_400_000,
        path: "/",
    });
};
