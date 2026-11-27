import { display_status, invoice_number } from "@/src/billing/types";
import type { Dictionary } from "@/src/i18n/is";
import { demo_mode } from "@/src/payments/store";
import { format_amount, type Currency } from "@/src/payments/types";
import { account_component } from "@/src/portal/account";
import { customers_component } from "@/src/portal/customers";
import { invoices_component } from "@/src/portal/invoices";
import { dcim_component } from "@/src/portal/dcim";
import { settings_component } from "@/src/portal/settings";
import { tools_component } from "@/src/portal/tools";
import { status_component } from "@/src/portal/status";
import { deploy_env } from "@/src/portal/auth/deploy-env";
import { portal_auth } from "@/src/portal/auth/mtls";
import { payments_component } from "@/src/portal/payments";
import express, { NextFunction, Request, Response } from "express";

/**
 * Staff portal ("Bakvinnsla") at /bakvinnsla. A yellow top bar with a component launcher (the 9-dot button) for
 * switching between components, and a sub-navigation for the component you're in. Payments is the first one.
 *
 * Access is mTLS + an explicit sign-in (src/portal/auth/mtls.ts). When that isn't configured the portal 404s.
 */

export type PortalComponent = {
    key: keyof Dictionary["portal"]["sections"];
    icon: string;
    /** Path under the portal root; components without one are listed in the launcher as coming soon. */
    path?: string;
};

export const PORTAL_COMPONENTS: PortalComponent[] = [
    { key: "payments", icon: "card", path: "/greidslur" },
    { key: "invoices", icon: "invoice", path: "/reikningar" },
    { key: "customers", icon: "users", path: "/vidskiptavinir" },
    { key: "dcim", icon: "server", path: "/dcim" },
    { key: "status", icon: "pulse", path: "/upplysingabord" },
    { key: "tools", icon: "tools", path: "/verkfaeri" },
    { key: "settings", icon: "settings", path: "/stillingar" },
    { key: "account", icon: "user", path: "/adgangur" },
];

const PORTAL_ROOT = "/bakvinnsla";

/** Forms post back to the same site; refuse cross-site POSTs (on top of the SameSite session cookie). */
const same_origin_posts = (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") return next();
    const origin = req.get("origin");
    if (origin && new URL(origin).host !== req.get("host")) {
        return res.status(403).send("Forbidden");
    }
    next();
};

const view_helpers = (req: Request, res: Response, next: NextFunction) => {
    const lang: string = res.locals.lang;
    const locale = lang === "is" ? "is-IS" : "en-GB";
    const tz = "Atlantic/Reykjavik";

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");

    res.locals.portal_root = PORTAL_ROOT;
    res.locals.portal_components = PORTAL_COMPONENTS;
    res.locals.demo_data = demo_mode();
    res.locals.money = (row: { amount: number; currency: Currency }) => format_amount(row, lang);
    res.locals.date = (d: Date | null) =>
        d ? new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", timeZone: tz }).format(d) : "";
    res.locals.datetime_long = (d: Date | null) =>
        d ? new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "medium", timeZone: tz }).format(d) : "";
    res.locals.datetime = (d: Date | null) =>
        d
            ? new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: tz }).format(d)
            : "";
    // Payment pages are linked on the public site, in the default language (the payer can switch on the page).
    // Production: PUBLIC_URL or arctictern.is (the portal may sit on its own host). Elsewhere: PUBLIC_URL or the
    // address the portal was opened on (same app, so the payment page works there too).
    const public_url =
        process.env.PUBLIC_URL ?? (deploy_env() === "production" ? "https://arctictern.is" : `${req.protocol}://${req.get("host")}`);
    res.locals.public_url = public_url;
    res.locals.pay_url = (id: string) => `${public_url}/greida/${id}`;
    res.locals.version = process.env.SOURCE_COMMIT?.slice(0, 7) ?? "dev";
    // Customers and invoices link to each other, so both bases (and invoice helpers) are available everywhere.
    res.locals.customers_base = `${PORTAL_ROOT}/vidskiptavinir`;
    res.locals.invoices_base = `${PORTAL_ROOT}/reikningar`;
    res.locals.invoice_number = invoice_number;
    res.locals.display_status = display_status;

    next();
};

const router = express.Router();
router.use(
    view_helpers,
    same_origin_posts,
    portal_auth({ sign_in: "/innskraning", sign_out: "/utskraning", home: `${PORTAL_ROOT}/greidslur` }),
);

router.get("/", (req, res) => res.redirect(res.locals.url(`${PORTAL_ROOT}/greidslur`)));
router.use("/greidslur", payments_component);
router.use("/reikningar", invoices_component);
router.use("/vidskiptavinir", customers_component);
router.use("/dcim", dcim_component);
router.use("/upplysingabord", status_component);
router.use("/verkfaeri", tools_component);
router.use("/stillingar", settings_component);
router.use("/adgangur", account_component);

export const portal_router = router;
export { PORTAL_ROOT };
