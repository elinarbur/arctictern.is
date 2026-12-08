import { EMAIL, h, text } from "@/src/portal/forms";
import { tools_page } from "@/src/portal/tools-nav";
import { secrets_available } from "@/src/settings/secrets";
import type { EvidenceKind } from "@/src/signing/evidence";
import {
    check_kennitala,
    clean_kennitala,
    format_kennitala,
    kennitala_from_identifier,
    OID_ORGANIZATION_IDENTIFIER,
    type KennitalaKind,
} from "@/src/signing/kennitala";
import {
    build_dn,
    csr_public_key,
    dn_value,
    is_pdf,
    is_signing_key_type,
    issue_certificate,
    KeyUnavailableError,
    new_authority,
    PdfUnsupportedError,
    sign_document,
    SIGNING_KEY_TYPES,
    verify_document,
    type VerifyReport,
} from "@/src/signing/service";
import {
    can_issue,
    can_sign,
    certificate_status,
    get_authority,
    get_certificate,
    list_authorities,
    list_certificates,
    list_signatures,
    log_signature,
    new_signature_id,
    revoke_certificate,
    type SigningAuthorityRow,
    type SigningCertificateRow,
} from "@/src/signing/store";
import { x509 } from "@arctictern/x509";
import { createHash } from "crypto";
import express, { NextFunction, Request, Response } from "express";
import multer from "multer";
import path from "path";

/**
 * Verkfærakassi → Undirritun (/bakvinnsla/verkfaeri/undirritun): document signing CAs, the certificates they
 * issue (one per signer, CN in an OU or another organisation), signing uploaded documents and checking
 * signatures. Quick and simple for now: keys are kept here, encrypted; no CRL/OCSP. See src/signing/.
 */

type Values = Record<string, string>;
type Errors = Record<string, string>;

const page = tools_page("signing");
const router = express.Router();

const MAX_UPLOAD_MB = 50;
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 2, fields: 20 },
});

/** multer's errors (file too large, unexpected field) become a form error instead of a 500. */
const files =
    (...names: string[]) =>
    (req: Request, res: Response, next: NextFunction) =>
        upload.fields(names.map((name) => ({ name, maxCount: 1 })))(req, res, (err: unknown) => {
            res.locals.upload_error = err ? String((err as Error).message ?? err) : null;
            next();
        });

const file = (req: Request, name: string): Express.Multer.File | null =>
    (req.files as Record<string, Express.Multer.File[]> | undefined)?.[name]?.[0] ?? null;

const who = (res: Response): string | null => res.locals.staff?.name ?? null;
const base = (res: Response) => `${res.locals.portal_root}/verkfaeri/undirritun`;

const clean_filename = (name: string) =>
    path
        .basename(name)
        .replace(/[\u0000-\u001f\u007f"\\/]/g, "")
        .trim()
        .slice(0, 200) || "skjal";
const content_disposition = (name: string) =>
    `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;

const cert_view = (pem: string) => {
    const c = new x509.X509Certificate(pem);
    return {
        subject: c.subject,
        issuer: c.issuer,
        serial: c.serialNumber,
        not_before: c.notBefore,
        not_after: c.notAfter,
    };
};

router.use((req, res, next) => {
    res.locals.signing_base = base(res);
    res.locals.key_types = SIGNING_KEY_TYPES;
    res.locals.can_store_keys = secrets_available();
    res.locals.cert_status = certificate_status;
    res.locals.format_kennitala = format_kennitala;
    res.locals.max_upload_mb = MAX_UPLOAD_MB;
    next();
});

// =====================================================================================================
// Overview: CAs, certificates, sign and verify
// =====================================================================================================

type OverviewExtra = {
    sign_values?: Values;
    sign_errors?: Errors;
    verify_errors?: Errors;
    report?: VerifyReport | null;
    status?: number;
};

const render_overview = async (res: Response, extra: OverviewExtra = {}) => {
    const [authorities, certificates, signatures] = await Promise.all([
        list_authorities(),
        list_certificates(),
        list_signatures(),
    ]);
    const by_cert = new Map(certificates.map((c) => [c.id, c]));
    res.status(extra.status ?? 200).render("portal/signing/index", {
        authorities: authorities.map((a) => ({
            ...a,
            issued: certificates.filter((c) => c.authority_id === a.id).length,
        })),
        certificates,
        signable: certificates.filter(can_sign),
        signatures: signatures.map((s) => ({ ...s, cert: by_cert.get(s.certificate_id) ?? null })),
        authority_name: (id: string) => authorities.find((a) => a.id === id)?.name ?? "",
        sign_values: extra.sign_values ?? {},
        sign_errors: extra.sign_errors ?? {},
        verify_errors: extra.verify_errors ?? {},
        report: extra.report ?? null,
    });
};

router.get(
    "/",
    page,
    h(async (req, res) =>
        render_overview(res, {
            sign_values: { certificate_id: String(req.query.skilriki ?? ""), format: "pdf", evidence: "signature" },
        }),
    ),
);

// =====================================================================================================
// CAs
// =====================================================================================================

const render_authority_form = (res: Response, values: Values, errors: Errors = {}) =>
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/signing/authority-new", { values, errors });

router.get("/vottun/ny", page, (req, res) =>
    render_authority_form(res, { cn: "", ou: "", o: "Arctic Tern ehf.", c: "IS", days: "3650", key_type: "ec-p384" }),
);

/** CN/OU/O/C/days/key type, shared by the CA and certificate forms. */
const read_subject = (req: Request, res: Response) => {
    const e = res.locals.t.portal.signing.errors;
    const values: Values = {
        cn: text(req, "cn", 64),
        ou: text(req, "ou", 64),
        o: text(req, "o", 64),
        c: text(req, "c", 2).toUpperCase(),
        days: text(req, "days", 6),
        key_type: text(req, "key_type", 20),
        person_id: text(req, "person_id", 12),
        organization_id: text(req, "organization_id", 12),
    };
    const errors: Errors = {};
    if (!values.cn) errors.cn = e.cn;
    // Kennitala: well formed, and of the right kind (a person's or an organisation's).
    const kennitala = (field: "person_id" | "organization_id", kind: KennitalaKind) => {
        if (!values[field]) return null;
        const kt = clean_kennitala(values[field]);
        const got = kt ? check_kennitala(kt) : null;
        if (!kt || !got) errors[field] = e.kennitala;
        else if (got !== kind)
            errors[field] = kind === "person" ? e.kennitala_not_person : e.kennitala_not_organisation;
        else return kt;
        return null;
    };
    const ids = {
        person_id: kennitala("person_id", "person"),
        organization_id: kennitala("organization_id", "organisation"),
    };
    if (values.c && !/^[A-Z]{2}$/.test(values.c)) errors.c = e.c;
    const days = Number(values.days);
    if (!(Number.isInteger(days) && days >= 1 && days <= 36500)) errors.days = e.days;
    if (!secrets_available()) errors.key_type = e.no_settings_key;
    return { values, errors, days, ids };
};

router.post(
    "/vottun",
    page,
    h(async (req, res) => {
        const { values, errors, days, ids } = read_subject(req, res);
        delete errors.person_id; // a CA has no personal kennitala
        if (!is_signing_key_type(values.key_type)) errors.key_type ??= res.locals.t.portal.signing.errors.key_type;
        if (Object.keys(errors).length) return render_authority_form(res, values, errors);
        const a = await new_authority({
            dn: build_dn({
                cn: values.cn,
                ou: values.ou || null,
                o: values.o || null,
                c: values.c || null,
                organization_id: ids.organization_id,
            }),
            days,
            key_type: values.key_type as (typeof SIGNING_KEY_TYPES)[number],
            created_by: who(res),
        });
        res.redirect(303, res.locals.url(`${base(res)}/vottun/${a.id}`));
    }),
);

const render_authority = async (res: Response, a: SigningAuthorityRow, values?: Values, errors: Errors = {}) => {
    const certificates = await list_certificates(a.id);
    res.status(Object.keys(errors).length ? 400 : 200).render("portal/signing/authority", {
        authority: a,
        info: cert_view(a.certificate),
        certificates,
        can_issue: can_issue(a),
        values: values ?? {
            cn: "",
            ou: "",
            o: dn_value(a.name, "O") ?? "",
            c: dn_value(a.name, "C") ?? "",
            organization_id: format_kennitala(
                kennitala_from_identifier(dn_value(a.name, OID_ORGANIZATION_IDENTIFIER), "NTRIS-") ?? "",
            ),
            person_id: "",
            email: "",
            days: "365",
            key_source: "generate",
            key_type: "ec-p256",
            csr: "",
        },
        errors,
    });
};

router.get(
    "/vottun/:id",
    page,
    h(async (req, res, next) => {
        const a = await get_authority(String(req.params.id));
        if (!a) return next();
        await render_authority(res, a);
    }),
);

router.get(
    "/vottun/:id/pem",
    h(async (req, res, next) => {
        const a = await get_authority(String(req.params.id));
        if (!a) return next();
        res.setHeader("Content-Type", "application/x-pem-file");
        res.setHeader("Content-Disposition", content_disposition(`ca-${a.key_id.slice(0, 8)}.pem`));
        res.send(a.certificate);
    }),
);

router.post(
    "/vottun/:id/skilriki",
    page,
    h(async (req, res, next) => {
        const a = await get_authority(String(req.params.id));
        if (!a) return next();
        const e = res.locals.t.portal.signing.errors;
        const { values, errors, days, ids } = read_subject(req, res);
        values.email = text(req, "email", 254);
        values.key_source = text(req, "key_source") === "csr" ? "csr" : "generate";
        values.csr = text(req, "csr", 20_000);
        if (values.email && !EMAIL.test(values.email)) errors.email = e.email;

        let key: { type: (typeof SIGNING_KEY_TYPES)[number] } | { csr: x509.PublicKey } | null = null;
        if (values.key_source === "csr") {
            delete errors.key_type; // nothing to store
            const r = await csr_public_key(values.csr);
            if (r.ok) key = { csr: r.publicKey };
            else errors.csr = e[`csr_${r.reason}`];
        } else if (is_signing_key_type(values.key_type)) {
            key = { type: values.key_type };
        } else {
            errors.key_type ??= e.key_type;
        }
        if (Object.keys(errors).length || !key) return render_authority(res, a, values, errors);

        try {
            const c = await issue_certificate(a, {
                cn: values.cn,
                ou: values.ou || null,
                o: values.o || null,
                c: values.c || null,
                email: values.email || null,
                person_id: ids.person_id,
                organization_id: ids.organization_id,
                days,
                key,
                created_by: who(res),
            });
            res.redirect(303, res.locals.url(`${base(res)}/skilriki/${c.id}`));
        } catch (err) {
            if (err instanceof KeyUnavailableError) return render_authority(res, a, values, { cn: e.key_unavailable });
            throw err;
        }
    }),
);

// =====================================================================================================
// Certificates
// =====================================================================================================

router.get(
    "/skilriki/:id",
    page,
    h(async (req, res, next) => {
        const c = await get_certificate(String(req.params.id));
        if (!c) return next();
        const [authority, signatures] = await Promise.all([get_authority(c.authority_id), list_signatures(c.id)]);
        res.render("portal/signing/certificate", {
            cert: c,
            authority,
            info: cert_view(c.certificate),
            status: certificate_status(c),
            can_sign: can_sign(c),
            signatures,
        });
    }),
);

router.get(
    "/skilriki/:id/pem",
    h(async (req, res, next) => {
        const c = await get_certificate(String(req.params.id));
        if (!c) return next();
        const chain = req.query.kedja !== undefined ? (await get_authority(c.authority_id))?.certificate : null;
        const name =
            c.common_name
                .normalize("NFD")
                .replace(/[^\w.-]+/g, "-")
                .replace(/^-|-$/g, "")
                .toLowerCase() || "skilriki";
        res.setHeader("Content-Type", "application/x-pem-file");
        res.setHeader("Content-Disposition", content_disposition(`${name}${chain ? "-chain" : ""}.pem`));
        res.send(chain ? c.certificate + chain : c.certificate);
    }),
);

router.post(
    "/skilriki/:id/afturkalla",
    h(async (req, res, next) => {
        const c = await get_certificate(String(req.params.id));
        if (!c) return next();
        await revoke_certificate(c.id);
        res.redirect(303, res.locals.url(`${base(res)}/skilriki/${c.id}`));
    }),
);

// =====================================================================================================
// Sign and verify
// =====================================================================================================

router.post(
    "/undirrita",
    page,
    files("document"),
    h(async (req, res) => {
        const e = res.locals.t.portal.signing.errors;
        const format = (["detached", "attached", "pdf"] as const).find((f) => f === text(req, "format")) ?? "detached";
        const values: Values = {
            certificate_id: text(req, "certificate_id", 60),
            format,
            reason: text(req, "reason", 200),
            location: text(req, "location", 100),
            evidence: (["none", "signature", "seal"] as const).find((k) => k === text(req, "evidence")) ?? "none",
        };
        const errors: Errors = {};
        if (res.locals.upload_error) errors.document = e.upload;
        const doc = file(req, "document");
        if (!doc && !errors.document) errors.document = e.document;
        if (doc && format === "pdf" && !is_pdf(doc.buffer)) errors.document = e.not_pdf;
        const cert: SigningCertificateRow | null = await get_certificate(values.certificate_id);
        const authority = cert ? await get_authority(cert.authority_id) : null;
        if (!cert || !authority || !can_sign(cert)) errors.certificate_id = e.certificate;
        if (Object.keys(errors).length)
            return render_overview(res, { sign_values: values, sign_errors: errors, status: 400 });

        const filename = clean_filename(Buffer.from(doc!.originalname, "latin1").toString("utf8"));
        const reference = new_signature_id();
        const ip = req.ip ?? null;
        const user_agent = req.get("user-agent")?.slice(0, 500) ?? null;
        let signed;
        try {
            signed = await sign_document(
                cert!,
                authority!,
                new Uint8Array(doc!.buffer),
                format,
                { reason: values.reason || null, location: values.location || null },
                values.evidence !== "none"
                    ? {
                          kind: values.evidence as EvidenceKind,
                          text: res.locals.t.portal.signing.evidence[values.evidence],
                          locale: res.locals.lang === "is" ? "is-IS" : "en-GB",
                          reference,
                          filename,
                          by: who(res),
                          ip,
                          user_agent,
                      }
                    : null,
            );
        } catch (err) {
            const field =
                err instanceof KeyUnavailableError
                    ? "certificate_id"
                    : err instanceof PdfUnsupportedError
                      ? "document"
                      : null;
            if (!field) throw err;
            const message = field === "certificate_id" ? e.key_unavailable : e.pdf_unsupported;
            return render_overview(res, { sign_values: values, sign_errors: { [field]: message }, status: 400 });
        }
        await log_signature({
            id: reference,
            certificate_id: cert!.id,
            filename,
            size: doc!.size,
            sha256: signed.sha256,
            signed_sha256: createHash("sha256").update(signed.output).digest("hex"),
            format,
            signed_by: who(res),
            ip,
            user_agent,
            evidence_kind: signed.evidence_kind,
        });

        const out = {
            detached: { type: "application/pkcs7-signature", name: `${filename}.p7s` },
            attached: { type: "application/pkcs7-mime", name: `${filename}.p7m` },
            pdf: { type: "application/pdf", name: `${filename.replace(/\.pdf$/i, "")}-undirritad.pdf` },
        }[format];
        res.setHeader("Content-Type", out.type);
        res.setHeader("Content-Disposition", content_disposition(out.name));
        res.send(signed.output);
    }),
);

/** Attached content from the last verify, for its download link (kept briefly, per staff member). */
const extracted = new Map<string, { content: Buffer; at: number }>();

router.post(
    "/stadfesta",
    page,
    files("signature", "document"),
    h(async (req, res) => {
        const e = res.locals.t.portal.signing.errors;
        // A signed PDF on its own may come in either field.
        let sig = file(req, "signature");
        let doc = file(req, "document");
        if (!sig && doc && is_pdf(doc.buffer)) [sig, doc] = [doc, null];
        if (res.locals.upload_error)
            return render_overview(res, { verify_errors: { signature: e.upload }, status: 400 });
        if (!sig) return render_overview(res, { verify_errors: { signature: e.signature_file }, status: 400 });
        const report = await verify_document(sig.buffer, doc?.buffer ?? null);
        if (!report.ok) {
            const field = report.reason === "needs_document" ? "document" : "signature";
            return render_overview(res, { verify_errors: { [field]: e[report.reason] }, status: 400 });
        }
        if (report.content) {
            const key = who(res) ?? "anon";
            extracted.set(key, { content: Buffer.from(report.content), at: Date.now() });
            res.locals.extracted_name =
                clean_filename(Buffer.from(sig.originalname, "latin1").toString("utf8")).replace(/\.p7m$/i, "") ||
                "skjal";
        }
        await render_overview(res, { report });
    }),
);

router.get("/stadfesta/efni", (req, res, next) => {
    const x = extracted.get(who(res) ?? "anon");
    if (!x || Date.now() - x.at > 15 * 60_000) return next();
    const name = clean_filename(String(req.query.nafn ?? "skjal"));
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", content_disposition(name));
    res.send(x.content);
});

export const signing_router = router;
