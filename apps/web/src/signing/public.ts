import { set_page_path } from "@/src/i18n";
import { rate_limit_store } from "@/src/kv";
import { ribbon } from "@/src/signing/evidence";
import {
    format_kennitala,
    kennitala_from_identifier,
    OID_ORGANIZATION_IDENTIFIER,
    OID_SERIAL_NUMBER,
} from "@/src/signing/kennitala";
import { dn_value, is_pdf, verify_document, type SignatureCheck } from "@/src/signing/service";
import { list_authorities, signature_by_signed_sha256 } from "@/src/signing/store";
import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";

const kt = (v: string | null) => (v ? format_kennitala(v) : null);

/**
 * The public verification page, /rafraen-undirritun/stadfesting-skjala (and /en/…). The evidence page's QR code
 * points at /stadfesta-undirritun, which redirects here (see signing_redirect).
 *
 *   GET  /                    the page: choose a signed PDF, or a .p7s/.p7m and the document
 *   POST /                    check it, and show the result on the same page
 *   GET  /vottunarstodvar.pem the CA certificates, to trust them in a PDF reader
 *
 * The same checks as Bakvinnsla (src/signing/service.ts), but only what's on the evidence page anyway: no staff
 * names, IP addresses or links into Bakvinnsla. Uploads are read in memory and not kept or logged.
 */

export const VERIFY_PATH = "/rafraen-undirritun/stadfesting-skjala";
const MAX_UPLOAD_MB = 25;

const router = express.Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 2, fields: 5 },
});

/** Checking signatures costs some CPU: 40 checks per 15 minutes per address (/56 for IPv6). */
const verify_limit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 40,
    standardHeaders: "draft-6",
    legacyHeaders: false,
    ipv6Subnet: 56,
    store: rate_limit_store("verify-signature"),
    passOnStoreError: true,
    handler: (req, res) => {
        render(res, { errors: { document: res.locals.t.verify_signature.errors.throttled }, status: 429 });
    },
});

// ---- The waves in the yellow header, like the evidence page -------------------------------------------

const HERO_W = 1440;
const HERO_H = 520;

/** Thin white lines across the right of the header; made once, it's the same for every request. */
const hero_waves = (() => {
    // Both bands come in from below the header's bottom edge, so no line ends show.
    const rise = (x: number) => Math.max(x - 300, 0) / (HERO_W - 300);
    const paths = [
        ...ribbon({
            lines: 46,
            center: (x) => HERO_H + 60 - 500 * Math.pow(rise(x), 1.1) + 14 * Math.sin(x / 90),
            half: (x) => 8 + 68 * Math.pow(rise(x), 1.3),
            period: 520,
            phase: 0.6,
            drift: 0.6,
            x0: 200,
            x1: HERO_W + 20,
        }),
        ...ribbon({
            lines: 30,
            center: (x) => HERO_H + 90 - Math.max(x - 500, 0) * 0.2,
            half: 40,
            period: 700,
            phase: 2.1,
            drift: 0.5,
            x0: 400,
            x1: HERO_W + 20,
        }),
    ];
    return `<svg viewBox="0 0 ${HERO_W} ${HERO_H}" preserveAspectRatio="xMaxYMid slice" class="h-full w-full" fill="none" stroke="white" stroke-width="0.8" stroke-opacity="0.55">${paths
        .map((d) => `<path d="${d}"/>`)
        .join("")}</svg>`;
})();

/** "8. desember 2026 kl. 14:05:12 (UTC)", as on the evidence page. */
const format_time = (d: Date, locale: string) => {
    const tz = "Atlantic/Reykjavik";
    const local = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "medium", timeZone: tz }).format(d);
    const zone =
        new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" })
            .formatToParts(d)
            .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
    return `${local} (UTC${zone.replace(/^GMT/, "").replace(/^[+-]0(?::00)?$/, "")})`;
};

// ---- Results -------------------------------------------------------------------------------------------

type PublicSignature = {
    valid: boolean;
    signer: {
        cn: string | null;
        ou: string | null;
        o: string | null;
        /** Kennitala from the certificate (PNOIS-/NTRIS-), formatted. */
        person_id: string | null;
        organization_id: string | null;
    } | null;
    /** The certificate claims to be qualified under eIDAS (see SignatureCheck.qualified). */
    qualified: boolean;
    signed_at: Date | null;
    authority: string | null;
    /** Issued under an external root (Íslandsrót), not by one of our CAs: who runs it and the root's name. */
    external: { operator: string; anchor: string } | null;
    certificate: "active" | "revoked" | "expired" | null;
    revoked_at: Date | null;
    notes: string[];
    good: boolean;
};

/** `later_covers`: a later signature in the same PDF is valid and covers the whole file, so this one not
 *  covering it is just that later signature, not a change. */
const public_view = (r: SignatureCheck, notes: Record<string, string>, later_covers: boolean): PublicSignature => {
    const n: string[] = [];
    if (!r.valid) n.push(r.failure === "unknown_signer" ? notes.unknown_signer : notes.bad);
    if (r.revoked_at_signing) n.push(notes.revoked_before);
    else if (r.ours?.revoked_at) n.push(notes.revoked_after);
    if (r.in_validity_at_signing === false) n.push(notes.outside_validity);
    if (r.covers_whole_file === false && !later_covers) n.push(notes.partial);
    const subject = r.signer_subject;
    return {
        valid: r.valid,
        signer: subject
            ? {
                  cn: dn_value(subject, "CN"),
                  ou: dn_value(subject, "OU"),
                  o: dn_value(subject, "O"),
                  person_id: kt(kennitala_from_identifier(dn_value(subject, OID_SERIAL_NUMBER), "PNOIS-")),
                  organization_id: kt(
                      kennitala_from_identifier(dn_value(subject, OID_ORGANIZATION_IDENTIFIER), "NTRIS-"),
                  ),
              }
            : null,
        qualified: !!r.qualified,
        signed_at: r.signing_time,
        authority: r.authority ? (dn_value(r.authority.name, "CN") ?? r.authority.name) : (r.external?.issuer ?? null),
        external: r.external ? { operator: r.external.operator, anchor: r.external.anchor } : null,
        certificate: r.ours_status,
        revoked_at: r.ours?.revoked_at ?? null,
        notes: n,
        // Valid, from our CA or under a trusted external root, not revoked before signing (as far as we know), in
        // its validity period. A later signature on top is fine for the earlier ones (covers_whole_file), so
        // that's a note, not a failure.
        good: r.valid && (!!r.authority || !!r.external) && !r.revoked_at_signing && r.in_validity_at_signing !== false,
    };
};

type Result = {
    /** valid: ours. trusted: issued under an external root (Íslandsrót); revocation not checked. */
    verdict: "valid" | "trusted" | "foreign" | "warning" | "invalid";
    /** "seal" when the file is one sealed in Bakvinnsla (Rafrænt innsigli): worded for a seal, no person. */
    kind: "signature" | "seal";
    signatures: PublicSignature[];
    sha256: string | null;
    reference: string | null;
};

type View = { result?: Result | null; errors?: Record<string, string>; status?: number };

const render = (res: Response, view: View = {}) => {
    res.status(view.status ?? (view.errors && Object.keys(view.errors).length ? 400 : 200)).render("signing/verify", {
        result: view.result ?? null,
        errors: view.errors ?? {},
        max_upload_mb: MAX_UPLOAD_MB,
        hero_waves,
        fmt_time: (d: Date) => format_time(d, res.locals.lang === "is" ? "is-IS" : "en-GB"),
    });
};

// ---- Routes --------------------------------------------------------------------------------------------

router.use((req, res, next) => {
    set_page_path(res, VERIFY_PATH);
    // Results describe someone's document: no caching, no referrer.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
});

router.get("/", (req, res) => render(res));

router.get("/vottunarstodvar.pem", async (req, res, next) => {
    try {
        const pems = (await list_authorities()).map((a) => a.certificate.trim());
        res.setHeader("Content-Type", "application/x-pem-file");
        res.setHeader("Content-Disposition", 'attachment; filename="arctictern-vottunarstodvar.pem"');
        res.send(pems.join("\n") + "\n");
    } catch (err) {
        next(err);
    }
});

router.post(
    "/",
    verify_limit,
    (req: Request, res: Response, next: NextFunction) =>
        upload.fields([
            { name: "document", maxCount: 1 },
            { name: "signature", maxCount: 1 },
        ])(req, res, (err: unknown) => {
            if (err) return render(res, { errors: { document: res.locals.t.verify_signature.errors.upload } });
            next();
        }),
    async (req: Request, res: Response, next: NextFunction) => {
        try {
            const t = res.locals.t.verify_signature;
            const files = req.files as Record<string, Express.Multer.File[]> | undefined;
            let doc = files?.document?.[0] ?? null;
            let sig = files?.signature?.[0] ?? null;
            // A signed PDF chosen in the signature field instead works too.
            if (!doc && sig && is_pdf(sig.buffer)) [doc, sig] = [sig, null];
            if (!doc) return render(res, { errors: { document: t.errors.document } });

            const report = sig
                ? await verify_document(sig.buffer, doc.buffer)
                : await verify_document(doc.buffer, null);
            if (!report.ok) {
                const field = report.reason === "needs_document" || !sig ? "document" : "signature";
                return render(res, { errors: { [field]: t.errors[report.reason] } });
            }

            const all = report.signatures;
            const signatures = all.map((r, i) =>
                public_view(
                    r,
                    t.notes,
                    all.slice(i + 1).some((later) => later.valid && later.covers_whole_file === true),
                ),
            );
            const verdict: Result["verdict"] = signatures.some((s) => !s.valid)
                ? "invalid"
                : signatures.every((s) => s.good && !s.notes.length)
                  ? signatures.some((s) => s.external)
                      ? "trusted"
                      : "valid"
                  : signatures.some((s) => !s.authority)
                    ? "foreign"
                    : "warning";
            // A signed PDF byte for byte as it was signed here: show the reference from the evidence page.
            const record =
                report.kind === "pdf" && report.document_sha256
                    ? await signature_by_signed_sha256(report.document_sha256)
                    : null;
            render(res, {
                result: {
                    verdict,
                    kind: record?.evidence_kind === "seal" ? "seal" : "signature",
                    signatures,
                    sha256: report.document_sha256,
                    reference: record?.id ?? null,
                },
            });
        } catch (err) {
            next(err);
        }
    },
);

export const signing_public_router = router;

/** /stadfesta-undirritun, the short address on the evidence page. 302: where it points may change. */
export const signing_redirect = (req: Request, res: Response) => res.redirect(302, res.locals.url(VERIFY_PATH));
