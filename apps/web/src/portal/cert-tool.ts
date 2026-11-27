import { detect, inspect, parse_input, PEM_LABELS, type InputObject, type Kind, type Recognition } from "@/src/api/inspect";
import { pick, type ViewerNote } from "@/src/api/viewer";
import { authority_status, credential_status } from "@/src/portal/api-keys";
import { h, text } from "@/src/portal/forms";
import { tools_page } from "@/src/portal/tools-nav";
import { decodeCert, encodeCert, toPem } from "@arctictern/x509";
import express, { Request, Response } from "express";

/**
 * Verkfærakassi → Skilríki (/bakvinnsla/verkfaeri/skilriki): a viewer and encoder for certificates, attribute
 * certificates, CSRs and CMS signed requests, as PEM, base64 or x509url. What's pasted is posted once and then
 * kept in the URL, encoded (?c=…&c=…), so the page can be reloaded, linked and its certification paths clicked
 * through. Our own API keys and CAs are pointed out. See src/api/inspect.ts.
 */

const page = tools_page("certs");
const router = express.Router();

/** Longer than this and the URL might not survive a proxy: the page says to paste fewer at a time. */
const MAX_QUERY = 12_000;

const base = (res: Response) => `${res.locals.portal_root}/verkfaeri/skilriki`;
const cn = (dn: string) => (/CN=((?:\\.|[^,])+)/.exec(dn)?.[1] ?? dn).replace(/\\(.)/g, "$1");

const note_for = (r: Recognition, res: Response): ViewerNote => {
    const t = res.locals.t.portal;
    const n = t.cert_tool.notes;
    const api = `${res.locals.portal_root}/stillingar/api`;
    switch (r.kind) {
        case "credential":
        case "signed_by": {
            const status = credential_status(r.credential);
            return {
                label: r.kind === "credential" ? n.credential : n.signed_by,
                name: r.credential.name,
                href: `${api}/${r.credential.id}`,
                status: t.api_keys.status[status],
                warn: status !== "active" && status !== "renewed",
            };
        }
        case "authority":
        case "authority_csr":
            return {
                label: r.kind === "authority" ? n.authority : n.authority_csr,
                name: cn(r.authority.name),
                href: `${api}/vottun/${r.authority.id}`,
                status: t.api_keys.authorities.status[authority_status(r.authority)],
                warn: false,
            };
        case "issued_unregistered":
            return { label: n.unregistered, name: cn(r.authority.name), href: `${api}/vottun/${r.authority.id}`, status: n.unregistered_status, warn: true };
    }
};

const render = async (req: Request, res: Response, input: string, objects: InputObject[] | null, error?: string) => {
    const ct = res.locals.t.portal.cert_tool;
    const query = objects ? objects.map((o) => `c=${encodeCert(o.der)}`).join("&") : "";
    let view = null;
    if (objects) {
        const result = await inspect(objects, ct.rows, ct.kinds as Record<Kind, string>, (der, kind) => `${base(res)}/pem?k=${kind}&c=${encodeCert(der)}`);
        const groups = result.groups.map((g) => ({
            ...g,
            items: g.items.map(({ recognition, ...item }) => (recognition ? { ...item, note: note_for(recognition, res) } : item)),
        }));
        const group = Math.min(Math.max(0, Number(req.query.hlutur) || 0), groups.length - 1);
        const here = `${base(res)}?${query}${group ? `&hlutur=${group}` : ""}`;
        const share = `${req.protocol}://${req.get("host")}${res.locals.url(`${base(res)}?${query}`)}`;
        view = { groups, group, items: groups[group].items, selected: pick(groups[group].items, req.query.skilriki), here, encoded: result.encoded, query, share };
    }
    res.status(error ? 400 : 200).render("portal/tools/certs", { input, error: error ?? null, view, tool_base: base(res) });
};

router.get(
    "/",
    page,
    h(async (req, res) => {
        const values = ([] as unknown[]).concat(req.query.c ?? []).filter((v): v is string => typeof v === "string").slice(0, 12);
        if (!values.length) return render(req, res, "", null);
        let objects: InputObject[];
        try {
            objects = values.map((v) => {
                const der = decodeCert(v);
                const kind = detect(der);
                if (!kind) throw new Error("unknown");
                return { der, kind, source: "x509url" as const };
            });
        } catch {
            return render(req, res, values.join("\n"), null, res.locals.t.portal.cert_tool.errors.unreadable);
        }
        await render(req, res, values.join("\n"), objects);
    }),
);

router.post(
    "/",
    page,
    h(async (req, res) => {
        const input = text(req, "input", 100_000);
        const e = res.locals.t.portal.cert_tool.errors;
        const parsed = parse_input(input);
        if (!parsed.ok) return render(req, res, input, null, e[parsed.error]);
        const query = parsed.objects.map((o) => `c=${encodeCert(o.der)}`).join("&");
        if (query.length > MAX_QUERY) return render(req, res, input, null, e.too_large);
        res.redirect(303, res.locals.url(`${base(res)}?${query}`));
    }),
);

/** One object as a PEM file (?c=<x509url>&k=<kind>). */
router.get("/pem", (req, res, next) => {
    try {
        const der = decodeCert(String(req.query.c ?? ""));
        const kind = (detect(der) ?? "certificate") as Kind;
        res.setHeader("Content-Type", "application/x-pem-file");
        res.setHeader("Content-Disposition", `attachment; filename="${kind.replace("_", "-")}-${encodeCert(der).slice(1, 9)}.pem"`);
        res.send(toPem(der, PEM_LABELS[kind]));
    } catch {
        next();
    }
});

export const cert_tool_router = router;
