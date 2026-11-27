import { parse_ip } from "@/src/dcim/ip";
import { VENDOR_ICONS, type VendorIcon } from "@/src/dcim/vendor-icons";
import { readFileSync } from "fs";
import path from "path";

/**
 * MAC address vendors (from the IEEE registry in data/oui.tsv; `pnpm oui:update` refreshes it) and EUI-64:
 * IPv6 addresses whose interface identifier is built from a MAC (…:xxff:fexx:xxxx), so the device's
 * manufacturer can be read straight out of the address.
 */

let registry: Map<string, string> | null = null;

/** Loaded on first use (≈40 000 lines); the file is next to the app, wherever it runs from. */
const load = () => {
    if (registry) return registry;
    registry = new Map();
    for (const dir of [process.cwd(), path.resolve(__dirname, "../.."), path.resolve(__dirname, "../../..")]) {
        try {
            const text = readFileSync(path.join(dir, "data/oui.tsv"), "utf8");
            for (const line of text.split("\n")) {
                if (!line || line.startsWith("#")) continue;
                const tab = line.indexOf("\t");
                registry.set(line.slice(0, tab), line.slice(tab + 1));
            }
            break;
        } catch {
            // Try the next place.
        }
    }
    return registry;
};

export type MacVendor = {
    mac: string;
    /** Locally administered (random, or made up by a hypervisor like QEMU's 52:54:00): no registered vendor. */
    local: boolean;
    /** IEEE organisation name, if the prefix is registered. */
    vendor: string | null;
    icon: VendorIcon | null;
};

/** "001a2b3c4d5e" (any separators) -> vendor details. */
export const mac_vendor = (mac: string): MacVendor | null => {
    const hex = mac.toLowerCase().replace(/[^0-9a-f]/g, "");
    if (hex.length !== 12) return null;
    const pretty = hex.match(/../g)!.join(":");
    const local = (parseInt(hex.slice(0, 2), 16) & 0x02) !== 0;
    const vendor = local ? null : (load().get(hex.slice(0, 6).toUpperCase()) ?? null);
    return { mac: pretty, local, vendor, icon: vendor ? (VENDOR_ICONS.find((i) => i.pattern.test(vendor)) ?? null) : null };
};

/** The MAC inside an EUI-64 IPv6 address (with the universal/local bit flipped back), or null if it isn't one. */
export const eui64_mac = (address: string) => {
    const ip = parse_ip(address);
    if (!ip || ip.family !== 6) return null;
    const iid = (ip.value & ((1n << 64n) - 1n)).toString(16).padStart(16, "0");
    if (iid.slice(6, 10) !== "fffe") return null;
    const first = (parseInt(iid.slice(0, 2), 16) ^ 0x02).toString(16).padStart(2, "0");
    return `${first}${iid.slice(2, 6)}${iid.slice(10)}`;
};

/** Vendor details for an EUI-64 IPv6 address, or null if it isn't one. */
export const eui64_vendor = (address: string) => {
    const mac = eui64_mac(address);
    return mac ? mac_vendor(mac) : null;
};
