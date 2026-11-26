import { trusted_fingerprints, type StaffIdentity } from "@/src/portal/auth/mtls";
import { decode_certificate } from "@/src/portal/auth/x509-decode";
import { portal_component } from "@/src/portal/component";
import { X509Certificate } from "crypto";
import express, { Request, Response } from "express";

/** "My account" component of the staff portal, mounted at /bakvinnsla/adgangur: profile and the presented certificate. */

const component = portal_component(
    "account",
    "/adgangur",
    [
        { key: "profile", path: "" },
        { key: "certificate", path: "/skilriki" },
    ],
    (t) => t.portal.account.nav,
);

export type ChainStatus = "ok" | "expired" | "not_yet_valid" | "bad_signature" | "unknown_issuer";

/** Each certificate in the presented chain, decoded, with whether it checks out against the next one up. */
const decode_chain = (identity: StaffIdentity) => {
    const trusted = trusted_fingerprints();
    const certs = identity.chain.map((raw) => new X509Certificate(raw));
    const now = Date.now();

    return identity.chain.map((raw, i) => {
        const x = certs[i];
        const issuer = certs[i + 1] ?? (x.checkIssued(x) ? x : null);
        const in_bundle = trusted.has(x.fingerprint256);

        let status: ChainStatus = "ok";
        if (now < new Date(x.validFrom).getTime()) status = "not_yet_valid";
        else if (now >= new Date(x.validTo).getTime()) status = "expired";
        else if (issuer && !(x.checkIssued(issuer) && x.verify(issuer.publicKey))) status = "bad_signature";
        else if (!issuer && !in_bundle) status = "unknown_issuer";

        return { ...decode_certificate(raw), status, trusted: in_bundle };
    });
};

const router = express.Router();

router.get("/", component("profile"), (req: Request, res: Response) => {
    const staff: StaffIdentity = res.locals.staff;
    return res.render("portal/account/profile", { chain: decode_chain(staff) });
});

/** Certificates in the chain are addressed by their SHA-256 thumbprint (lowercase hex), not their position. */
const thumbprint_param = (value: unknown) => (typeof value === "string" ? value.toLowerCase().replace(/:/g, "") : "");

router.get("/skilriki", component("certificate"), (req: Request, res: Response) => {
    const chain = decode_chain(res.locals.staff);
    if (!chain.length) return res.render("portal/account/no-certificate");
    const wanted = thumbprint_param(req.query.sha256);
    const index = wanted ? chain.findIndex((c) => c.thumbprint_sha256 === wanted) : 0;
    if (index < 0) return res.redirect(303, res.locals.url(`${res.locals.component_base}/skilriki`));
    return res.render("portal/account/certificate", { chain, selected: index });
});

/** Download one certificate of the presented chain as PEM (.crt opens in the OS certificate viewer). */
router.get("/skilriki/:sha256.crt", (req: Request, res: Response) => {
    const staff: StaffIdentity = res.locals.staff;
    const wanted = thumbprint_param(req.params.sha256);
    const cert = staff.chain.map(decode_certificate).find((c) => c.thumbprint_sha256 === wanted);
    if (!cert) return res.status(404).end();

    const name = cert.common_name.replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, "_").trim().slice(0, 60) || "certificate";
    res.setHeader("Content-Type", "application/x-x509-ca-cert");
    res.setHeader(
        "Content-Disposition",
        `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}.crt"; filename*=UTF-8''${encodeURIComponent(name)}.crt`,
    );
    return res.end(Buffer.from(cert.pem));
});

export const account_component = router;
