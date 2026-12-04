import { portal_component } from "@/src/portal/component";

/** Top bar and sub-navigation of the Settings component (shared by settings.ts and api-keys.ts). */
export const settings_page = portal_component(
    "settings",
    "/stillingar",
    [
        { key: "payday", path: "/payday" },
        { key: "verifone", path: "/verifone" },
        { key: "api", path: "/api" },
        { key: "access", path: "/adgangur" },
    ],
    (t) => t.portal.settings.nav,
);
