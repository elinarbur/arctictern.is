import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { AsnConvert } from "@peculiar/asn1-schema";
import { GeneralName, Name } from "@peculiar/asn1-x509";

export type NameKind = "dns" | "email" | "uri" | "dn" | "ip";

export function generalName(kind: NameKind, value: string): GeneralName {
  const v = value.trim();
  if (!v) throw new Error(`Empty ${kind} name`);
  switch (kind) {
    case "dns": return new GeneralName({ dNSName: v });
    case "email": return new GeneralName({ rfc822Name: v });
    case "uri": return new GeneralName({ uniformResourceIdentifier: v });
    case "ip": return new GeneralName({ iPAddress: v });
    case "dn": return new GeneralName({ directoryName: dnToAsn(v) });
  }
}

export function dnToAsn(dn: string): Name {
  return AsnConvert.parse(new x509.Name(dn).toArrayBuffer(), Name);
}

export function asnToDn(name: Name): string {
  return new x509.Name(AsnConvert.serialize(name)).toString();
}

export function generalNameToString(g: GeneralName | undefined): string {
  if (!g) return "(none)";
  if (g.dNSName) return `DNS:${g.dNSName}`;
  if (g.rfc822Name) return `email:${g.rfc822Name}`;
  if (g.uniformResourceIdentifier) return `URI:${g.uniformResourceIdentifier}`;
  if (g.iPAddress) return `IP:${g.iPAddress}`;
  if (g.directoryName) return asnToDn(g.directoryName);
  if (g.registeredID) return `RID:${g.registeredID}`;
  return "(other name)";
}

/** DER TLV boundaries at `offset`. */
export function readTlv(der: Uint8Array, offset = 0) {
  const tag = der[offset];
  let p = offset + 1;
  let len = der[p++];
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | der[p++];
  }
  return { tag, start: offset, contentStart: p, end: p + len };
}

/** The direct children of the constructed element at `offset`, as TLV boundaries. */
export function childrenOf(der: Uint8Array, offset = 0) {
  const parent = readTlv(der, offset);
  const out: ReturnType<typeof readTlv>[] = [];
  for (let p = parent.contentStart; p < parent.end; ) {
    const t = readTlv(der, p);
    out.push(t);
    p = t.end;
  }
  return out;
}

/** Raw bytes of the first child of the outer SEQUENCE: the signed "TBS" part of a cert/AC. */
export function firstChild(der: Uint8Array): Uint8Array {
  const outer = readTlv(der);
  const child = readTlv(der, outer.contentStart);
  return der.subarray(child.start, child.end);
}

/** OBJECT IDENTIFIER content bytes → dotted string. */
export function decodeOid(content: Uint8Array): string {
  const arcs: number[] = [];
  let n = 0;
  for (const b of content) {
    n = n * 128 + (b & 0x7f);
    if (!(b & 0x80)) { arcs.push(n); n = 0; }
  }
  const first = arcs.shift() ?? 0;
  const head = first < 40 ? [0, first] : first < 80 ? [1, first - 40] : [2, first - 80];
  return [...head, ...arcs].join(".");
}

/** Build one DER TLV. */
export function tlv(tag: number, content: Uint8Array): Uint8Array {
  const n = content.length;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  const out = new Uint8Array(1 + len.length + n);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
}

/** Minimal DER for a UTF8String. */
export function utf8String(s: string): ArrayBuffer {
  return tlv(0x0c, Buffer.from(s, "utf8")).buffer as ArrayBuffer;
}

/** Best-effort display of an attribute value we don't have a schema for. */
export function displayUnknownValue(v: ArrayBuffer): string {
  const b = new Uint8Array(v);
  const t = readTlv(b);
  const content = Buffer.from(b.subarray(t.contentStart, t.end));
  // UTF8String, PrintableString, IA5String, VisibleString
  if ([0x0c, 0x13, 0x16, 0x1a].includes(t.tag)) return JSON.stringify(content.toString("utf8"));
  return `0x${Buffer.from(b).toString("hex")}`;
}

export const hex = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof ArrayBuffer ? new Uint8Array(b) : b).toString("hex");
