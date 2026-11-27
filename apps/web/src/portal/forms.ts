import type { NextFunction, Request, Response } from "express";

/** Small helpers for reading portal form posts. */

/** A trimmed string field, cut to `max`. */
export const text = (req: Request, key: string, max = 200) => {
    const v = req.body?.[key];
    return typeof v === "string" ? v.trim().slice(0, max) : "";
};

/** A repeated field (name="x" several times) as an array of trimmed strings. */
export const list = (req: Request, key: string, max = 200) => {
    const v = req.body?.[key];
    return (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => String(x).trim().slice(0, max));
};

/** A checkbox: present and not "0". */
export const checked = (req: Request, key: string) => {
    const v = req.body?.[key];
    return v !== undefined && v !== "0" && v !== "";
};

export const optional = (s: string) => (s ? s : null);

export const query = (req: Request, key: string) => (typeof req.query[key] === "string" ? (req.query[key] as string) : "");

/** Wraps an async handler so errors reach Express. */
export const h =
    (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
    (req: Request, res: Response, next: NextFunction) =>
        fn(req, res, next).catch(next);

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
