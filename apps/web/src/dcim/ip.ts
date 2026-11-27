import { isIPv4, isIPv6 } from "net";

/**
 * IPv4/IPv6 arithmetic for IPAM: parsing, canonical formatting (RFC 5952 for IPv6), CIDR maths, finding the
 * next free address, and EUI-64. Addresses are BigInts so both families share the same code.
 */

export type Family = 4 | 6;
export type Ip = { family: Family; value: bigint };
export type Cidr = { family: Family; network: bigint; length: number };

const bits = (family: Family) => (family === 4 ? 32 : 128);
const mask = (family: Family, length: number) => {
    const total = BigInt(bits(family));
    const all = (1n << total) - 1n;
    return length === 0 ? 0n : (all << (total - BigInt(length))) & all;
};

// ---- Parsing / formatting -----------------------------------------------------------------------

const parse_v4 = (s: string) => s.split(".").reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n);

const parse_v6 = (s: string) => {
    // An embedded IPv4 tail ("::ffff:192.0.2.1") becomes two hextets.
    let text = s.toLowerCase().replace(/%.*$/, "");
    const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (v4) {
        const n = parse_v4(v4[1]);
        text = text.slice(0, -v4[1].length) + `${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
    }

    const [head, tail] = text.split("::");
    const head_parts = head ? head.split(":") : [];
    const tail_parts = tail !== undefined && tail !== "" ? tail.split(":") : [];
    const missing = 8 - head_parts.length - tail_parts.length;
    const parts = tail === undefined ? head_parts : [...head_parts, ...Array(missing).fill("0"), ...tail_parts];

    return parts.reduce((acc, h) => (acc << 16n) | BigInt(parseInt(h, 16)), 0n);
};

export const parse_ip = (input: string): Ip | null => {
    const s = input.trim();
    if (isIPv4(s)) return { family: 4, value: parse_v4(s) };
    if (isIPv6(s)) return { family: 6, value: parse_v6(s) };
    return null;
};

export const format_ip = (ip: Ip): string => {
    if (ip.family === 4) {
        return [24n, 16n, 8n, 0n].map((shift) => String((ip.value >> shift) & 0xffn)).join(".");
    }

    const groups = Array.from({ length: 8 }, (_, i) => Number((ip.value >> BigInt((7 - i) * 16)) & 0xffffn));

    // RFC 5952: compress the longest run of two or more zero groups (the first one on a tie).
    let best = { start: -1, len: 0 };
    for (let i = 0; i < 8; ) {
        if (groups[i] !== 0) {
            i++;
            continue;
        }
        let j = i;
        while (j < 8 && groups[j] === 0) j++;
        if (j - i > best.len && j - i >= 2) best = { start: i, len: j - i };
        i = j;
    }

    const hex = groups.map((g) => g.toString(16));
    if (best.start < 0) return hex.join(":");
    return `${hex.slice(0, best.start).join(":")}::${hex.slice(best.start + best.len).join(":")}`;
};

/** "10.0.0.7/24" -> 10.0.0.0/24. Host bits are cleared, so the result is always the network itself. */
export const parse_cidr = (input: string): Cidr | null => {
    const [addr, len, ...rest] = input.trim().split("/");
    if (rest.length || len === undefined || !/^\d{1,3}$/.test(len)) return null;
    const ip = parse_ip(addr);
    const length = Number(len);
    if (!ip || length > bits(ip.family)) return null;
    return { family: ip.family, network: ip.value & mask(ip.family, length), length };
};

export const format_cidr = (c: Cidr) => `${format_ip({ family: c.family, value: c.network })}/${c.length}`;

// ---- CIDR maths ---------------------------------------------------------------------------------

export const contains = (c: Cidr, ip: Ip) => c.family === ip.family && (ip.value & mask(c.family, c.length)) === c.network;

/** Whether `child` lies inside `parent` (and is not the same prefix). */
export const is_subnet_of = (child: Cidr, parent: Cidr) =>
    child.family === parent.family &&
    child.length > parent.length &&
    (child.network & mask(parent.family, parent.length)) === parent.network;

export const size = (c: Cidr) => 1n << BigInt(bits(c.family) - c.length);

const last = (c: Cidr) => c.network + size(c) - 1n;

/**
 * Range of assignable host addresses. IPv4 skips the network and broadcast addresses (except /31 and /32);
 * IPv6 skips the all-zeros Subnet-Router anycast address (except /127 and /128).
 */
export const usable_range = (c: Cidr) => {
    const host_bits = bits(c.family) - c.length;
    if (c.family === 4) return host_bits <= 1 ? { first: c.network, last: last(c) } : { first: c.network + 1n, last: last(c) - 1n };
    return host_bits <= 1 ? { first: c.network, last: last(c) } : { first: c.network + 1n, last: last(c) };
};

export const usable_count = (c: Cidr) => {
    const r = usable_range(c);
    return r.last - r.first + 1n;
};

/** The lowest usable address not in `used` (values), or null if the prefix is full. */
export const next_free = (c: Cidr, used: Iterable<bigint>, max_steps = 1_000_000): Ip | null => {
    const taken = new Set(used);
    const { first, last: end } = usable_range(c);
    for (let v = first, steps = 0; v <= end && steps < max_steps; v++, steps++) {
        if (!taken.has(v)) return { family: c.family, value: v };
    }
    return null;
};

// ---- MAC / EUI-64 ---------------------------------------------------------------------------------

/** Accepts aa:bb:cc:dd:ee:ff, aa-bb-cc-dd-ee-ff, aabb.ccdd.eeff and aabbccddeeff; returns aa:bb:cc:dd:ee:ff. */
export const normalize_mac = (input: string): string | null => {
    const hex = input.trim().toLowerCase().replace(/[:\-.\s]/g, "");
    if (!/^[0-9a-f]{12}$/.test(hex)) return null;
    return hex.match(/../g)!.join(":");
};

/**
 * Modified EUI-64 (RFC 4291 appendix A): flip the universal/local bit of the MAC's first byte and put ff:fe in
 * the middle, giving the interface identifier for a /64. SLAAC only works on /64s, so other lengths are refused.
 */
export const eui64 = (c: Cidr, mac: string): Ip | null => {
    const normalized = normalize_mac(mac);
    if (!normalized || c.family !== 6 || c.length !== 64) return null;
    const b = normalized.split(":").map((h) => parseInt(h, 16));
    const iid = [b[0] ^ 0x02, b[1], b[2], 0xff, 0xfe, b[3], b[4], b[5]].reduce((acc, x) => (acc << 8n) | BigInt(x), 0n);
    return { family: 6, value: c.network | iid };
};

/** Sort key: IPv4 before IPv6, then numerically. */
export const compare_ips = (a: Ip, b: Ip) => (a.family !== b.family ? a.family - b.family : a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
