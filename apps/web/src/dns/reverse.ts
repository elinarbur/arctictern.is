import { format_ip, parse_cidr, parse_ip, type Ip } from "@/src/dcim/ip";

/**
 * Reverse zones (in-addr.arpa / ip6.arpa): owner names are addresses written backwards, which is easy for IPv4
 * and miserable for IPv6 (32 nibbles). These convert between the two, so records can be shown and entered as
 * plain addresses:
 *
 *   zone 1.20.10.in-addr.arpa,              owner "10"           <-> 10.20.1.10
 *   zone 0.2.0.0.0.0.0.1.8.b.d.0.1.0.0.2.ip6.arpa, owner "0.1.0.0.…" <-> 2001:db8:1000:20::10
 */

const V4 = ".in-addr.arpa";
const V6 = ".ip6.arpa";

export const is_reverse_zone = (zone: string) => zone.endsWith(V4) || zone.endsWith(V6);

/** The labels of the zone itself, most significant first ("1.20.10.in-addr.arpa" -> ["10", "20", "1"]). */
const zone_parts = (zone: string) => {
    if (zone.endsWith(V4)) return { family: 4 as const, parts: zone.slice(0, -V4.length).split(".").reverse() };
    if (zone.endsWith(V6)) return { family: 6 as const, parts: zone.slice(0, -V6.length).split(".").reverse() };
    return null;
};

/** The address an owner name in a reverse zone stands for, if it names a single address (not "@" or a delegation). */
export const owner_to_ip = (owner: string, zone: string): string | null => {
    const z = zone_parts(zone);
    if (!z || owner === "@") return null;
    const parts = [...z.parts, ...owner.split(".").reverse()];
    if (z.family === 4) {
        if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return null;
        return parts.map(Number).join(".");
    }
    if (parts.length !== 32 || !parts.every((p) => /^[0-9a-f]$/.test(p))) return null;
    const hex = parts.join("");
    const ip = parse_ip(hex.match(/.{4}/g)!.join(":"));
    return ip ? format_ip(ip) : null;
};

/** The owner name for an address in this reverse zone; null if it isn't an address, or not inside the zone. */
export const ip_to_owner = (address: string, zone: string): string | null => {
    const z = zone_parts(zone);
    const ip: Ip | null = parse_ip(address.trim());
    if (!z || !ip || ip.family !== z.family) return null;

    const all =
        ip.family === 4
            ? Array.from({ length: 4 }, (_, i) => String(Number((ip.value >> BigInt(8 * (3 - i))) & 0xffn)))
            : ip.value.toString(16).padStart(32, "0").split("");
    // The zone covers the first labels; they have to match, and the rest (reversed) is the owner name.
    if (z.parts.length >= all.length || z.parts.some((p, i) => p !== all[i])) return null;
    return all.slice(z.parts.length).reverse().join(".");
};

/** The network a reverse zone covers, for display: "10.20.1.0/24", "2001:db8:1000:20::/64". */
export const zone_network = (zone: string): string | null => {
    const z = zone_parts(zone);
    if (!z) return null;
    if (z.family === 4) {
        if (z.parts.length > 4 || !z.parts.every((p) => /^\d{1,3}$/.test(p))) return null;
        const octets = [...z.parts, "0", "0", "0", "0"].slice(0, 4);
        return `${octets.join(".")}/${z.parts.length * 8}`;
    }
    if (z.parts.length > 32 || !z.parts.every((p) => /^[0-9a-f]$/.test(p))) return null;
    const hex = z.parts.join("").padEnd(32, "0");
    const ip = parse_ip(hex.match(/.{4}/g)!.join(":"));
    return ip ? `${format_ip(ip)}/${z.parts.length * 4}` : null;
};

/**
 * The reverse zone for a network typed as a prefix: "10.20.1.0/24" -> "1.20.10.in-addr.arpa",
 * "2001:db8:1000:20::/64" -> "0.2.0.0.0.0.0.1.8.b.d.0.1.0.0.2.ip6.arpa". Host bits are ignored.
 * Reverse zones follow label boundaries, so IPv4 needs /8, /16 or /24 and IPv6 a multiple of 4:
 * returns { error: "boundary" } otherwise, and null if the input isn't a prefix at all.
 */
export const cidr_to_reverse_zone = (input: string): { zone: string } | { error: "boundary" } | null => {
    const c = parse_cidr(input);
    if (!c) return null;
    if (c.family === 4) {
        if (c.length === 0 || c.length > 24 || c.length % 8) return { error: "boundary" };
        const octets = Array.from({ length: c.length / 8 }, (_, i) => String(Number((c.network >> BigInt(8 * (3 - i))) & 0xffn)));
        return { zone: `${octets.reverse().join(".")}.in-addr.arpa` };
    }
    if (c.length === 0 || c.length > 124 || c.length % 4) return { error: "boundary" };
    const nibbles = c.network.toString(16).padStart(32, "0").slice(0, c.length / 4).split("");
    return { zone: `${nibbles.reverse().join(".")}.ip6.arpa` };
};
