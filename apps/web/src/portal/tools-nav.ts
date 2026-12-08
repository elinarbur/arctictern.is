import { portal_component } from "@/src/portal/component";

/** Top bar and sub-navigation of the Tools component (Verkfærakassi): one tab per tool. */
export const tools_page = portal_component(
    "tools",
    "/verkfaeri",
    [
        { key: "webhooks", path: "/vefkrokar" },
        { key: "certs", path: "/skilriki" },
        { key: "uploads", path: "/gagnasendingar" },
        { key: "secrets", path: "/leyndarmal" },
        { key: "signing", path: "/undirritun" },
    ],
    (t) => t.portal.tools.nav,
);
