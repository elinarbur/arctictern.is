/**
 * RFC 5755 attribute certificates: a signed bag of attributes bound to a
 * holder. Unlike a public-key certificate there's no key in it. The holder
 * is either a name, or a pointer (issuer + serial) to a real certificate.
 */
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
import { Attribute, AuthorityKeyIdentifier, Certificate, Extension, Extensions, GeneralName, GeneralNames, KeyIdentifier } from "@peculiar/asn1-x509";
import {
  AttCertIssuer, AttCertValidityPeriod, AttCertVersion, AttributeCertificate, AttributeCertificateInfo, Holder,
  IssuerSerial, RoleSyntax, Target, Targets, V2Form,
  id_aca_chargingIdentity, id_aca_group, id_at_role, id_ce_targetInformation,
} from "@peculiar/asn1-x509-attr";
import { algInfoFor, keyIdOf, sign, toArrayBuffer, verify, type Signer } from "./signer";
import { childrenOf, decodeOid, displayUnknownValue, firstChild, generalName, generalNameToString, hex, tlv, utf8String, type NameKind } from "./asn1util";

const id_ce_noRevAvail = "2.5.29.56";
const OID_RE = /^[0-2](\.(0|[1-9]\d*))+$/;

/** Friendly names for the attribute types the UI offers. */
export const ATTR_TYPES = {
  role: { oid: id_at_role, label: "role" },
  group: { oid: id_aca_group, label: "group" },
  charging: { oid: id_aca_chargingIdentity, label: "chargingIdentity" },
} as const;

export interface AttrInput {
  type: keyof typeof ATTR_TYPES | "custom";
  oid?: string;
  value: string;
}

export interface AttrCertOptions {
  signer: Signer;
  /** Holder by name, or by reference to an existing public-key certificate. */
  holder: { kind: NameKind; value: string } | { cert: x509.X509Certificate };
  attributes: AttrInput[];
  minutes: number;
  /** targetInformation: who the AC is meant for (like a JWT "aud"). */
  targets?: string[];
  /** noRevAvail: "don't bother looking for revocation info". */
  noRevAvail?: boolean;
}

/*
 * IetfAttrSyntax ::= SEQUENCE { policyAuthority [0] GeneralNames OPTIONAL,
 *                               values SEQUENCE OF CHOICE { octets, oid, string } }
 * Hand-rolled because @peculiar/asn1-x509-attr 3.1.0 declares the CHOICE as a
 * plain class (no @AsnType(Choice)), so it encodes each value wrapped in an
 * extra SEQUENCE and can't parse spec-correct input.
 */
function encodeIetfAttrStrings(strings: string[]): ArrayBuffer {
  const values = strings.map((s) => new Uint8Array(utf8String(s)));
  const seqOf = tlv(0x30, Buffer.concat(values));
  return toArrayBuffer(tlv(0x30, seqOf));
}

function decodeIetfAttrValues(der: Uint8Array): string[] {
  const parts = childrenOf(der);
  const valuesSeq = parts.find((p) => p.tag === 0x30);
  if (!valuesSeq) return [];
  return childrenOf(der, valuesSeq.start).map((v) => {
    const content = Buffer.from(der.subarray(v.contentStart, v.end));
    if (v.tag === 0x0c) return content.toString("utf8");
    if (v.tag === 0x06) return `OID ${decodeOid(content)}`;
    return `0x${content.toString("hex")}`;
  });
}

function buildAttributes(inputs: AttrInput[]): Attribute[] {
  // RFC 5755: each attribute type appears at most once, so group values by OID.
  const byOid = new Map<string, AttrInput[]>();
  for (const a of inputs) {
    if (!a.value.trim()) continue;
    const oid = a.type === "custom" ? (a.oid ?? "").trim() : ATTR_TYPES[a.type]?.oid;
    if (!oid || !OID_RE.test(oid)) throw new Error(`Bad attribute OID: ${JSON.stringify(a.oid ?? a.type)}`);
    byOid.set(oid, [...(byOid.get(oid) ?? []), a]);
  }
  if (!byOid.size) throw new Error("Add at least one attribute");

  return [...byOid].map(([oid, items]) => {
    let values: ArrayBuffer[];
    if (oid === id_at_role) {
      // One RoleSyntax value per role; roleName must be a URI.
      values = items.map((i) => {
        const v = i.value.trim();
        const uri = /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `urn:role:${v}`;
        return AsnConvert.serialize(new RoleSyntax({ roleName: new GeneralName({ uniformResourceIdentifier: uri }) }));
      });
    } else if (oid === id_aca_group || oid === id_aca_chargingIdentity) {
      // IetfAttrSyntax: one value holding a list.
      values = [encodeIetfAttrStrings(items.map((i) => i.value.trim()))];
    } else {
      values = items.map((i) => utf8String(i.value));
    }
    return new Attribute({ type: oid, values });
  });
}

function randomSerial(): ArrayBuffer {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[0] &= 0x7f; // keep it a positive INTEGER
  if (b[0] === 0) b[0] = 1; // and minimally encoded
  return b.buffer;
}

/** Second precision: DER GeneralizedTime must not carry a trailing fraction. */
const wholeSeconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);

export async function createAttributeCertificate(opts: AttrCertOptions): Promise<Buffer> {
  const { signer } = opts;
  const info = algInfoFor(signer.cert);
  const signerAsn = AsnConvert.parse(signer.cert.rawData, Certificate);

  const holder = "cert" in opts.holder
    ? new Holder({
        baseCertificateID: (() => {
          const c = AsnConvert.parse(opts.holder.cert.rawData, Certificate);
          return new IssuerSerial({
            issuer: new GeneralNames([new GeneralName({ directoryName: c.tbsCertificate.issuer })]),
            serial: c.tbsCertificate.serialNumber,
          });
        })(),
      })
    : new Holder({ entityName: new GeneralNames([generalName(opts.holder.kind, opts.holder.value)]) });

  const extensions = [
    new Extension({
      extnID: "2.5.29.35",
      critical: false,
      extnValue: new OctetString(AsnConvert.serialize(new AuthorityKeyIdentifier({
        keyIdentifier: new KeyIdentifier(Buffer.from(await keyIdOf(signer.cert), "hex")),
      }))),
    }),
  ];
  const targets = (opts.targets ?? []).map((t) => t.trim()).filter(Boolean);
  if (targets.length) {
    extensions.push(new Extension({
      extnID: id_ce_targetInformation,
      critical: true, // RFC 5755 says this one MUST be critical
      extnValue: new OctetString(AsnConvert.serialize(new Targets(
        targets.map((t) => new Target({ targetName: generalName(t.includes(":") ? "uri" : "dns", t) })),
      ))),
    }));
  }
  if (opts.noRevAvail) {
    extensions.push(new Extension({ extnID: id_ce_noRevAvail, critical: false, extnValue: new OctetString(new Uint8Array([0x05, 0x00])) }));
  }

  const now = Date.now();
  const acinfo = new AttributeCertificateInfo({
    version: AttCertVersion.v2,
    holder,
    // RFC 5755: issuer MUST be v2Form with exactly one directoryName.
    issuer: new AttCertIssuer({
      v2Form: new V2Form({ issuerName: new GeneralNames([new GeneralName({ directoryName: signerAsn.tbsCertificate.subject })]) }),
    }),
    signature: info.sigAlgId,
    serialNumber: randomSerial(),
    attrCertValidityPeriod: new AttCertValidityPeriod({
      notBeforeTime: wholeSeconds(now),
      notAfterTime: wholeSeconds(now + Math.max(1, opts.minutes) * 60_000),
    }),
    attributes: buildAttributes(opts.attributes),
    extensions: new Extensions(extensions),
  });

  const tbs = AsnConvert.serialize(acinfo);
  const ac = new AttributeCertificate({ acinfo, signatureAlgorithm: info.sigAlgId, signatureValue: await sign(signer, tbs) });
  return Buffer.from(AsnConvert.serialize(ac));
}

// ---------------------------------------------------------------------------
// Parsing and verification (Arctic Tern fork: structured results instead of the playground's display strings)
// ---------------------------------------------------------------------------

/** "urn:role:admin" -> "admin"; other URIs are returned as they are. */
const roleValue = (g: GeneralName | undefined) => {
  if (!g) return "";
  const uri = g.uniformResourceIdentifier;
  if (uri) return uri.startsWith("urn:role:") ? uri.slice("urn:role:".length) : uri;
  return generalNameToString(g);
};

export interface ParsedAttributeCertificate {
  /** Serial number, lower-case hex without leading zeros. */
  serial: string;
  /** Holder names (directory names as RFC 4514 strings, others as "DNS:…", "URI:…"). */
  holders: string[];
  /** Holder by reference to a public-key certificate, if that's how it's identified. */
  holderCert: { issuer: string[]; serial: string } | null;
  issuer: string[];
  /** Authority key identifier (hex): which CA key signed it. */
  authorityKeyId: string | null;
  notBefore: Date;
  notAfter: Date;
  roles: string[];
  groups: string[];
  /** targetInformation: who it's meant for, like a JWT's "aud". */
  targets: string[];
  /** Other attributes, by OID. */
  other: Record<string, string[]>;
  /** Extensions marked critical that this parser doesn't understand (a verifier must refuse these). */
  unknownCritical: string[];
  signatureAlgorithm: string;
  /** Version as written in the certificate (RFC 5755: always 2). */
  version: number;
  /** The signature, hex. */
  signatureValue: string;
}

const stripZeros = (h: string) => h.replace(/^0+(?=.)/, "");

export function parseAttributeCertificate(der: Uint8Array): ParsedAttributeCertificate {
  const ac = AsnConvert.parse(der, AttributeCertificate);
  const i = ac.acinfo;
  const out: ParsedAttributeCertificate = {
    serial: stripZeros(hex(i.serialNumber)),
    holders: [...(i.holder.entityName ?? [])].map(generalNameToString),
    holderCert: i.holder.baseCertificateID
      ? { issuer: [...i.holder.baseCertificateID.issuer].map(generalNameToString), serial: stripZeros(hex(i.holder.baseCertificateID.serial)) }
      : null,
    issuer: [...(i.issuer.v2Form?.issuerName ?? i.issuer.v1Form ?? [])].map(generalNameToString),
    authorityKeyId: null,
    notBefore: i.attrCertValidityPeriod.notBeforeTime,
    notAfter: i.attrCertValidityPeriod.notAfterTime,
    roles: [],
    groups: [],
    targets: [],
    other: {},
    unknownCritical: [],
    signatureAlgorithm: ac.signatureAlgorithm.algorithm,
    version: Number(i.version) + 1,
    signatureValue: hex(ac.signatureValue),
  };
  for (const a of i.attributes) {
    if (a.type === id_at_role) out.roles.push(...a.values.map((v) => roleValue(AsnConvert.parse(v, RoleSyntax).roleName)));
    else if (a.type === id_aca_group) out.groups.push(...a.values.flatMap((v) => decodeIetfAttrValues(new Uint8Array(v))));
    else out.other[a.type] = [...(out.other[a.type] ?? []), ...a.values.map(displayUnknownValue)];
  }
  for (const e of i.extensions ?? []) {
    if (e.extnID === "2.5.29.35") {
      const aki = AsnConvert.parse(e.extnValue, AuthorityKeyIdentifier);
      if (aki.keyIdentifier) out.authorityKeyId = hex(aki.keyIdentifier.buffer);
    } else if (e.extnID === id_ce_targetInformation) {
      const t = AsnConvert.parse(e.extnValue, Targets);
      out.targets.push(...t.map((x) => {
        const g = x.targetName ?? x.targetGroup;
        return g?.uniformResourceIdentifier ?? g?.dNSName ?? generalNameToString(g);
      }));
    } else if (e.extnID === id_ce_noRevAvail) {
      // Informational.
    } else if (e.critical) {
      out.unknownCritical.push(e.extnID);
    }
  }
  return out;
}

/** Whether the attribute certificate's signature was made by `issuerCert`'s key. Doesn't look at dates or audience. */
export async function verifyAttributeCertificate(der: Uint8Array, issuerCert: x509.X509Certificate): Promise<boolean> {
  const ac = AsnConvert.parse(der, AttributeCertificate);
  return verify(issuerCert, firstChild(der), ac.signatureValue);
}
