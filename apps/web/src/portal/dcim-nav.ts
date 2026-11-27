import { portal_component } from "@/src/portal/component";

/** Top bar and sub-navigation of the DCIM component (shared by its routers: IPAM/VMs in dcim.ts, DNS in dns.ts). */
export const dcim_page = portal_component(
    "dcim",
    "/dcim",
    [
        { key: "ipam", path: "" },
        { key: "vms", path: "/velar" },
        { key: "dns", path: "/dns" },
    ],
    (t) => t.portal.dcim.nav,
);
