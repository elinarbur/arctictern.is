/**
 * x509url — encode X.509 certificates (and other PKI DER: attribute
 * certificates, CMS messages) as short, URL-safe strings.
 *
 * Wire format:  <tag><base64url payload, no padding>
 *
 *   tag  payload
 *   ---  -------------------------------------------------------------
 *   R    raw DER
 *   D    raw DEFLATE (RFC 1951) of DER, primed with X509_DICTIONARY_V1
 *   E    raw DEFLATE of DER, primed with PKI_DICTIONARY_V2 (v1 + CMS/AC fragments)
 *   B    Brotli (RFC 7932) of DER
 *
 * The encoder tries every method and keeps the shortest. The output alphabet
 * is [A-Za-z0-9_-], all "unreserved" URL characters, so the string can be
 * dropped into a query parameter without any percent-encoding.
 *
 * Certificates are mostly high-entropy (public key + signature), so the win
 * comes from compressing the structural boilerplate: OIDs, algorithm
 * identifiers, extension headers. A plain compressor has nothing to match
 * those against in a ~500 byte input, so DEFLATE gets a preset dictionary of
 * common X.509 DER fragments.
 *
 * NEVER edit a published dictionary: decoding depends on it byte for byte.
 * To improve one, add a new dictionary under a new tag.
 */
import { deflateRawSync, inflateRawSync, brotliCompressSync, brotliDecompressSync, constants as z } from "node:zlib";

export type Method = "R" | "D" | "E" | "B";

export interface EncodeResult {
  /** The URL-safe encoded certificate. */
  encoded: string;
  /** Which method won. */
  method: Method;
  /** DER length in bytes. */
  derBytes: number;
  /** Length of a plain PEM body (standard base64, padded, no headers/newlines) for comparison. */
  plainBase64Chars: number;
  /** Encoded length per method, in characters including the tag. */
  candidates: Record<Method, number>;
}

// ---------------------------------------------------------------------------
// Preset dictionary (v1). Deflate prefers matches that are closer to the end
// of the dictionary (shorter back-distances), so the most common fragments go last.
// ---------------------------------------------------------------------------
const DICT_FRAGMENTS_V1: string[] = [
  // Text that shows up in public WebPKI certs
  "http://crl.", "http://ocsp.", "http://", "https://", ".crl", ".crt", ".com", ".org", ".net",
  "www.", "Let's Encrypt", "DigiCert Inc", "Google Trust Services", "Amazon", "Sectigo Limited",
  // CA/B Forum + policy OIDs
  "3008060667810c010201", "3008060667810c010202", "0603551d20", "0603551d1f",
  // Signed Certificate Timestamp list
  "060a2b06010401d679020402",
  // Authority Information Access (OCSP + caIssuers)
  "06082b06010505070101", "06082b0601050507300186", "06082b0601050507300286",
  // P-384 / RSA-SHA384+512 / ECDSA-SHA384
  "3076301006072a8648ce3d020106052b81040022036200 04",
  "300d06092a864886f70d01010c0500", "300d06092a864886f70d01010d0500",
  "300a06082a8648ce3d040303",
  // Ed25519
  "302a300506032b6570032100", "300506032b6570",
  // Name attributes (C, ST, L, O, OU, CN, emailAddress)
  "06092a864886f70d010901", "0603550406130255 53", "06035504080c", "06035504070c",
  "060355040b0c", "060355040a0c", "06035504030c", "0603550403 13",
  // RSA-2048 SubjectPublicKeyInfo prefix + exponent 65537
  "30820122300d06092a864886f70d0101010500038201 0f003082010a0282010100", "0203010001",
  // Extensions
  "3082", "a382", "a3",
  "0603551d1104", "3082", // subjectAltName (dNSName tag 0x82 follows)
  "301d0603551d250416301406082b0601050507030106082b06010505070302", // EKU serverAuth+clientAuth
  "300e0603551d0f0101ff040403020186", "300e0603551d0f0101ff0404030207 80",
  "300e0603551d0f0101ff0404030205a0", // keyUsage variants
  "300f0603551d130101ff040530030101ff", "300c0603551d130101ff04023000", // basicConstraints
  "301f0603551d23041830168014", // authorityKeyIdentifier
  "301d0603551d0e04160414", // subjectKeyIdentifier
  // Validity (two UTCTimes)
  "301e170d", "5a170d", "5a30",
  // Signature algorithms: RSA-SHA256, ECDSA-SHA256
  "300d06092a864886f70d01010b0500", "300a06082a8648ce3d040302",
  // P-256 SubjectPublicKeyInfo prefix
  "3059301306072a8648ce3d020106082a8648ce3d030107034200 04",
  // TBSCertificate opener: version v3 + serial
  "a00302010202",
];

/** Fragments made only of [0-9a-f ] are hex (must be whole bytes); anything else is ASCII text. */
function buildDictionary(fragments: string[]): Buffer {
  return Buffer.concat(
    fragments.map((f) => {
      if (!/^[0-9a-f ]+$/.test(f)) return Buffer.from(f, "latin1");
      const hex = f.replace(/ /g, "");
      if (hex.length % 2) throw new Error(`Odd-length hex fragment: ${f}`);
      return Buffer.from(hex, "hex");
    }),
  );
}

export const X509_DICTIONARY_V1: Buffer = buildDictionary(DICT_FRAGMENTS_V1);

// ---------------------------------------------------------------------------
// Dictionary v2 = v1 followed by CMS SignedData + attribute certificate
// fragments, so those sit closest to the input (cheapest to reference).
// Plain certificates usually still do better with v1; the encoder picks.
// ---------------------------------------------------------------------------
const DICT_FRAGMENTS_V2_EXTRA: string[] = [
  // Attribute certificates (RFC 5755)
  "urn:role:", "0603551d37", "30090603551d3804020500", // targetInformation, noRevAvail
  "06082b06010505070a03", "06082b06010505070a04", // chargingIdentity, group
  "0603550448", "180f", "a182", // role attribute, GeneralizedTime, issuer v2Form
  // CMS: digest algorithms (with and without NULL params)
  "300d06096086480165030402030500", "300d06096086480165030402020500", "300d06096086480165030402010500",
  "300b0609608648016503040203", "300b0609608648016503040202",
  // SignedData header (v1 / v3) + SET OF { sha256 }
  "020101310d300b0609608648016503040201", "020103310d300b0609608648016503040201",
  // encapContentInfo id-data
  "300b06092a864886f70d010701", "06092a864886f70d010701a0",
  // Signed attributes: contentType=id-data, signingTime, messageDigest (sha256)
  "301806092a864886f70d010903310b06092a864886f70d010701",
  "301c06092a864886f70d010905310f170d",
  "302f06092a864886f70d01090431220420",
  // SignerInfo v3 with subjectKeyIdentifier sid
  "0201038014",
  // ContentInfo opener: id-signedData [0]
  "06092a864886f70d010702a0",
];

export const PKI_DICTIONARY_V2: Buffer = Buffer.concat([X509_DICTIONARY_V1, buildDictionary(DICT_FRAGMENTS_V2_EXTRA)]);

// ---------------------------------------------------------------------------
// PEM / DER helpers
// ---------------------------------------------------------------------------
const PEM_RE = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]+?)-----END \1-----/;

/** Accepts a PEM string (any label), a bare base64 string, or DER bytes. Returns DER. */
export function toDer(input: string | Uint8Array): Buffer {
  if (typeof input !== "string") return Buffer.from(input);
  const m = PEM_RE.exec(input);
  const b64 = (m ? m[2] : input).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(b64)) throw new Error("Input is not PEM, base64, or DER");
  const der = Buffer.from(b64, b64.includes("-") || b64.includes("_") ? "base64url" : "base64");
  assertDerSequence(der);
  return der;
}

export function derToPem(der: Uint8Array, label = "CERTIFICATE"): string {
  const lines = Buffer.from(der).toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** Cheap sanity check: an outer DER SEQUENCE whose length matches the buffer exactly. */
function assertDerSequence(der: Buffer): void {
  if (der.length < 4 || der[0] !== 0x30) throw new Error("Not a DER SEQUENCE");
  let len = der[1];
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4) throw new Error("Bad DER length");
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | der[2 + i];
    hdr += n;
  }
  if (hdr + len !== der.length) throw new Error(`DER length mismatch (header says ${hdr + len}, got ${der.length})`);
}

// ---------------------------------------------------------------------------
// Encode / decode
// ---------------------------------------------------------------------------
function deflateBest(der: Buffer, dictionary: Buffer): Buffer {
  let best: Buffer | undefined;
  for (const strategy of [z.Z_DEFAULT_STRATEGY, z.Z_FILTERED]) {
    const out = deflateRawSync(der, { level: 9, memLevel: 9, windowBits: 15, strategy, dictionary });
    if (!best || out.length < best.length) best = out;
  }
  return best!;
}

function brotli(der: Buffer): Buffer {
  return brotliCompressSync(der, {
    params: {
      [z.BROTLI_PARAM_QUALITY]: z.BROTLI_MAX_QUALITY,
      [z.BROTLI_PARAM_MODE]: z.BROTLI_MODE_GENERIC,
      [z.BROTLI_PARAM_SIZE_HINT]: der.length,
    },
  });
}

/** Encode a certificate (or any DER SEQUENCE) and report how each method fared. */
export function encodeCertDetailed(input: string | Uint8Array): EncodeResult {
  const der = toDer(input);
  const payloads: Record<Method, Buffer> = {
    R: der,
    D: deflateBest(der, X509_DICTIONARY_V1),
    E: deflateBest(der, PKI_DICTIONARY_V2),
    B: brotli(der),
  };

  let method: Method = "R";
  const candidates = {} as Record<Method, number>;
  for (const m of Object.keys(payloads) as Method[]) {
    candidates[m] = 1 + Math.ceil((payloads[m].length * 4) / 3);
    if (payloads[m].length < payloads[method].length) method = m;
  }

  return {
    encoded: method + payloads[method].toString("base64url"),
    method,
    derBytes: der.length,
    plainBase64Chars: der.toString("base64").length,
    candidates,
  };
}

/** Encode a certificate (PEM, base64, or DER) into a short URL-safe string. */
export function encodeCert(input: string | Uint8Array): string {
  return encodeCertDetailed(input).encoded;
}

/** Max decompressed size; bounds decompression-bomb damage from hostile query strings. */
const MAX_DER_BYTES = 64 * 1024;

/** Decode a string produced by encodeCert back to DER bytes. */
export function decodeCert(encoded: string): Buffer {
  const s = encoded.trim();
  const tag = s[0] as Method;
  const body = s.slice(1);
  if (!/^[A-Za-z0-9_-]*$/.test(body)) throw new Error("Payload is not base64url");
  const payload = Buffer.from(body, "base64url");

  let der: Buffer;
  switch (tag) {
    case "R": der = payload; break;
    case "D": der = inflateRawSync(payload, { dictionary: X509_DICTIONARY_V1, maxOutputLength: MAX_DER_BYTES }); break;
    case "E": der = inflateRawSync(payload, { dictionary: PKI_DICTIONARY_V2, maxOutputLength: MAX_DER_BYTES }); break;
    case "B": der = brotliDecompressSync(payload, { maxOutputLength: MAX_DER_BYTES }); break;
    default: throw new Error(`Unknown encoding tag ${JSON.stringify(s[0] ?? "")}`);
  }
  assertDerSequence(der);
  return der;
}

/** Decode straight to a PEM string. */
export function decodeCertToPem(encoded: string, label = "CERTIFICATE"): string {
  return derToPem(decodeCert(encoded), label);
}

/** Generic aliases: the format works for any DER SEQUENCE, not only certificates. */
export const encodeDer = encodeCert;
export const encodeDerDetailed = encodeCertDetailed;
export const decodeDer = decodeCert;
