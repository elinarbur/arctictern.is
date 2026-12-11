import type { Response } from "express";

/**
 * Error headers for portal (htmx) endpoints. These endpoints send back HTML, so an error is only visible on the
 * page. The headers put the same error in the response, where you can see it in DevTools (Network → Headers):
 *
 *   Arctic-Tern-Error-Code:    a stable, machine-readable code, for example "form_invalid"
 *   Arctic-Tern-Error-Message: a short human-readable text, for a form "field: message; field: message"
 *
 * Header values can only hold Latin-1. Icelandic letters are in Latin-1, so messages in Icelandic are sent as they
 * are. Other characters become "?", and line breaks become spaces.
 *
 * TODO: use this on all endpoints that return an error, not only Aðgangsstýring.
 */

export const ERROR_CODE_HEADER = "Arctic-Tern-Error-Code";
export const ERROR_MESSAGE_HEADER = "Arctic-Tern-Error-Message";

const MAX_MESSAGE = 1000;

/** Makes a string safe for a header value. */
const header_value = (s: string) =>
    s
        .replace(/[\r\n\t]+/g, " ")
        .replace(/[^\x20-\x7e\xa0-\xff]/g, "?")
        .trim()
        .slice(0, MAX_MESSAGE);

/** Sets the error headers on a response. */
export const set_error_headers = (res: Response, code: string, message?: string) => {
    res.set(ERROR_CODE_HEADER, header_value(code));
    if (message) res.set(ERROR_MESSAGE_HEADER, header_value(message));
};

/** Sets the error headers for a form that failed validation. Does nothing when there are no errors. */
export const set_form_error_headers = (res: Response, errors: Record<string, string>, code = "form_invalid") => {
    const entries = Object.entries(errors);
    if (!entries.length) return;
    set_error_headers(res, code, entries.map(([field, message]) => `${field}: ${message}`).join("; "));
};
