/**
 * CMS (RFC 5652) SignedData: the X.509 world's equivalent of a JWS.
 * Signs arbitrary content, optionally carrying the signer's certificate.
 */
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { AsnConvert, OctetString } from "@peculiar/asn1-schema";
import { Certificate, SubjectKeyIdentifier, Time } from "@peculiar/asn1-x509";
import {
  Attribute, CertificateChoices, CertificateSet, CMSVersion, ContentInfo, DigestAlgorithmIdentifiers,
  EncapsulatedContent, EncapsulatedContentInfo, IssuerAndSerialNumber, SignedData, SignerIdentifier,
  SignerInfo, SignerInfos, id_data, id_signedData,
} from "@peculiar/asn1-cms";
import { MessageDigest, SigningTime, id_contentType, id_messageDigest, id_signingTime } from "@peculiar/asn1-cms";
import { algInfoFor, keyIdOf, sign, toArrayBuffer, verify, type Signer } from "./signer";
import { asnToDn, childrenOf, hex } from "./asn1util";

export interface CmsOptions {
  signer: Signer;
  /** Text (signed as UTF-8) or raw bytes. */
  content: string | Uint8Array;
  /** Omit the content from the structure; the verifier must supply it. */
  detached?: boolean;
  /** Embed the signer certificate (self-contained, but much bigger). */
  includeCert?: boolean;
  /** More certificates to embed after the signer's (its CA chain), so verifiers can build the path. */
  extraCerts?: x509.X509Certificate[];
  /** Sign contentType + messageDigest + signingTime instead of the raw content. */
  signedAttrs?: boolean;
  /** Identify the signer by subject key ID (short) or issuer + serial (classic). */
  sid?: "ski" | "issuerSerial";
  /** signingTime to put in the signed attributes (default: now). */
  signingTime?: Date;
}

const ID_DATA_DER = new Uint8Array([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x01]).buffer;

async function digest(alg: string, data: Uint8Array): Promise<ArrayBuffer> {
  return crypto.subtle.digest(alg, toArrayBuffer(data));
}

/** DER SET OF requires elements sorted by their encoding. */
function sortedAttributes(attrs: Attribute[]): Attribute[] {
  return attrs
    .map((a) => ({ a, der: Buffer.from(AsnConvert.serialize(a)) }))
    .sort((x, y) => Buffer.compare(x.der, y.der))
    .map((x) => x.a);
}

/**
 * The bytes that get signed when signedAttrs are present: the [0] IMPLICIT
 * element exactly as encoded in the SignerInfo at `offset`, re-tagged as a
 * SET (0x31). Read from the DER rather than re-encoded, so foreign messages
 * verify byte-for-byte. (asn1-schema 3.1.0 doesn't populate `signedAttrsRaw`
 * for SET OF fields, which is why this isn't using it.)
 */
function signedAttrsForSigning(der: Uint8Array, signerInfoOffset = 0): Uint8Array {
  const kids = childrenOf(der, signerInfoOffset);
  const attrs = kids[3];
  if (!attrs || attrs.tag !== 0xa0) throw new Error("SignerInfo has no signed attributes");
  const b = new Uint8Array(der.subarray(attrs.start, attrs.end));
  b[0] = 0x31;
  return b;
}

/** Offset of the first SignerInfo inside a ContentInfo{SignedData}. */
function firstSignerInfoOffset(der: Uint8Array): number {
  const [, explicit] = childrenOf(der);
  const [sd] = childrenOf(der, explicit.start);
  const sdKids = childrenOf(der, sd.start);
  const signerInfos = sdKids[sdKids.length - 1];
  return childrenOf(der, signerInfos.start)[0].start;
}

export async function createSignedData(opts: CmsOptions): Promise<Buffer> {
  const { signer } = opts;
  const info = algInfoFor(signer.cert);
  const content = typeof opts.content === "string" ? new Uint8Array(Buffer.from(opts.content, "utf8")) : opts.content;
  const certAsn = AsnConvert.parse(signer.cert.rawData, Certificate);

  const sid = opts.sid === "issuerSerial"
    ? new SignerIdentifier({ issuerAndSerialNumber: new IssuerAndSerialNumber({ issuer: certAsn.tbsCertificate.issuer, serialNumber: certAsn.tbsCertificate.serialNumber }) })
    : new SignerIdentifier({ subjectKeyIdentifier: new SubjectKeyIdentifier(Buffer.from(await keyIdOf(signer.cert), "hex")) });

  const signerInfo = new SignerInfo({
    version: opts.sid === "issuerSerial" ? CMSVersion.v1 : CMSVersion.v3,
    sid,
    digestAlgorithm: info.digestAlgId,
    signatureAlgorithm: info.sigAlgId,
  });

  if (opts.signedAttrs ?? true) {
    signerInfo.signedAttrs = sortedAttributes([
      new Attribute({ attrType: id_contentType, attrValues: [ID_DATA_DER] }),
      new Attribute({ attrType: id_messageDigest, attrValues: [AsnConvert.serialize(new MessageDigest(await digest(info.digest, content)))] }),
      new Attribute({ attrType: id_signingTime, attrValues: [AsnConvert.serialize(new SigningTime(new Date(Math.floor((opts.signingTime ?? new Date()).getTime() / 1000) * 1000)))] }),
    ]);
    // Serialize once to get the exact [0]-tagged bytes the encoder will emit, then sign them as a SET.
    signerInfo.signature = new OctetString(0);
    const draft = new Uint8Array(AsnConvert.serialize(signerInfo));
    signerInfo.signature = new OctetString(await sign(signer, signedAttrsForSigning(draft)));
  } else {
    signerInfo.signature = new OctetString(await sign(signer, content));
  }

  const signedData = new SignedData({
    version: opts.sid === "issuerSerial" ? CMSVersion.v1 : CMSVersion.v3,
    digestAlgorithms: new DigestAlgorithmIdentifiers([info.digestAlgId]),
    encapContentInfo: new EncapsulatedContentInfo({
      eContentType: id_data,
      eContent: opts.detached ? undefined : new EncapsulatedContent({ single: new OctetString(content) }),
    }),
    certificates: opts.includeCert || opts.extraCerts?.length
      ? new CertificateSet([
          ...(opts.includeCert ? [certAsn] : []),
          ...(opts.extraCerts ?? []).map((c) => AsnConvert.parse(c.rawData, Certificate)),
        ].map((certificate) => new CertificateChoices({ certificate })))
      : undefined,
    signerInfos: new SignerInfos([signerInfo]),
  });

  return Buffer.from(AsnConvert.serialize(new ContentInfo({ contentType: id_signedData, content: AsnConvert.serialize(signedData) })));
}

// ---------------------------------------------------------------------------
// Verification (Arctic Tern fork: the caller resolves the signer certificate, from its own records)
// ---------------------------------------------------------------------------

/** How the signer identified itself. */
export type SignerId = { subjectKeyIdentifier: string } | { issuer: string; serial: string };

export interface VerifyOptions {
  /** The content, when the signature is detached (not carried in the structure). */
  detachedContent?: Uint8Array;
  /**
   * Finds the signer's certificate. Gets the signer ID and any certificates embedded in the message; returning
   * an embedded one means trusting it, so check it against your own records first.
   */
  resolveSigner: (sid: SignerId, embedded: x509.X509Certificate[]) => Promise<x509.X509Certificate | undefined>;
}

export type VerifyResult =
  | { valid: true; signer: x509.X509Certificate; signingTime: Date | null; content: Uint8Array; sid: SignerId }
  | { valid: false; reason: "not_signed_data" | "no_signer" | "no_content" | "unknown_signer" | "digest_mismatch" | "bad_signature"; sid?: SignerId };

export async function verifySignedData(der: Uint8Array, opts: VerifyOptions): Promise<VerifyResult> {
  const ci = AsnConvert.parse(der, ContentInfo);
  if (ci.contentType !== id_signedData) return { valid: false, reason: "not_signed_data" };
  const sd = AsnConvert.parse(ci.content, SignedData);
  const si = sd.signerInfos[0];
  if (!si) return { valid: false, reason: "no_signer" };

  const embedded = sd.encapContentInfo.eContent?.single ?? (sd.encapContentInfo.eContent?.any ? new OctetString(sd.encapContentInfo.eContent.any) : undefined);
  const content = embedded ? new Uint8Array(embedded.buffer) : opts.detachedContent;
  const sid: SignerId = si.sid.subjectKeyIdentifier
    ? { subjectKeyIdentifier: hex(si.sid.subjectKeyIdentifier.buffer) }
    : { issuer: asnToDn(si.sid.issuerAndSerialNumber!.issuer), serial: hex(si.sid.issuerAndSerialNumber!.serialNumber).replace(/^0+(?=.)/, "") };
  if (!content) return { valid: false, reason: "no_content", sid };

  const embeddedCerts = (sd.certificates ?? []).flatMap((c) => (c.certificate ? [new x509.X509Certificate(AsnConvert.serialize(c.certificate))] : []));
  const signer = await opts.resolveSigner(sid, embeddedCerts);
  if (!signer) return { valid: false, reason: "unknown_signer", sid };

  const info = algInfoFor(signer);
  let signingTime: Date | null = null;
  if (si.signedAttrs?.length) {
    const md = si.signedAttrs.find((a) => a.attrType === id_messageDigest);
    const expected = md ? hex(AsnConvert.parse(md.attrValues[0], MessageDigest).buffer) : "";
    if (expected !== hex(await digest(info.digest, content))) return { valid: false, reason: "digest_mismatch", sid };
    if (!(await verify(signer, signedAttrsForSigning(der, firstSignerInfoOffset(der)), si.signature))) return { valid: false, reason: "bad_signature", sid };
    const st = si.signedAttrs.find((a) => a.attrType === id_signingTime);
    if (st) signingTime = AsnConvert.parse(st.attrValues[0], Time).getTime();
  } else if (!(await verify(signer, content, si.signature))) {
    return { valid: false, reason: "bad_signature", sid };
  }
  return { valid: true, signer, signingTime, content, sid };
}

// ---------------------------------------------------------------------------
// Inspecting (no verification: a detached signature can't be checked without its content)
// ---------------------------------------------------------------------------

export interface SignedDataInfo {
  /** eContentType OID (id-data for our signed requests). */
  contentType: string;
  /** The signed content isn't carried in the message (our signed requests sign the request, sent alongside). */
  detached: boolean;
  content: Uint8Array | null;
  /** Digest algorithm OIDs the message declares. */
  digestAlgorithms: string[];
  signerCount: number;
  /** The first signer: who, with what, when, and which signed attributes (OIDs). */
  sid: SignerId | null;
  digestAlgorithm: string | null;
  signatureAlgorithm: string | null;
  signingTime: Date | null;
  signedAttributes: string[];
  signatureValue: string | null;
  /** Certificates carried in the message, DER. */
  certificates: Uint8Array[];
}

/** What a CMS SignedData message contains; null if it isn't one. */
export function inspectSignedData(der: Uint8Array): SignedDataInfo | null {
  const ci = AsnConvert.parse(der, ContentInfo);
  if (ci.contentType !== id_signedData) return null;
  const sd = AsnConvert.parse(ci.content, SignedData);
  const si = sd.signerInfos[0];
  const embedded = sd.encapContentInfo.eContent?.single ?? (sd.encapContentInfo.eContent?.any ? new OctetString(sd.encapContentInfo.eContent.any) : undefined);
  const sid: SignerId | null = !si
    ? null
    : si.sid.subjectKeyIdentifier
      ? { subjectKeyIdentifier: hex(si.sid.subjectKeyIdentifier.buffer) }
      : { issuer: asnToDn(si.sid.issuerAndSerialNumber!.issuer), serial: hex(si.sid.issuerAndSerialNumber!.serialNumber).replace(/^0+(?=.)/, "") };
  const st = si?.signedAttrs?.find((a) => a.attrType === id_signingTime);
  return {
    contentType: sd.encapContentInfo.eContentType,
    detached: !embedded,
    content: embedded ? new Uint8Array(embedded.buffer) : null,
    digestAlgorithms: [...sd.digestAlgorithms].map((a) => a.algorithm),
    signerCount: sd.signerInfos.length,
    sid,
    digestAlgorithm: si?.digestAlgorithm.algorithm ?? null,
    signatureAlgorithm: si?.signatureAlgorithm.algorithm ?? null,
    signingTime: st ? AsnConvert.parse(st.attrValues[0], Time).getTime() : null,
    signedAttributes: (si?.signedAttrs ?? []).map((a) => a.attrType),
    signatureValue: si ? hex(si.signature.buffer) : null,
    certificates: (sd.certificates ?? []).flatMap((c) => (c.certificate ? [new Uint8Array(AsnConvert.serialize(c.certificate))] : [])),
  };
}
