/**
 * Signing primitives shared by the attribute-certificate and CMS builders.
 *
 * Forked from x509url's playground (signer.ts): the playground authority and its in-memory registry of
 * "known" certificates are gone; callers look up certificates themselves (Arctic Tern keeps them in Postgres).
 */
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { AlgorithmIdentifier } from "@peculiar/asn1-x509";

x509.cryptoProvider.set(globalThis.crypto);

export interface Signer {
  cert: x509.X509Certificate;
  privateKey: CryptoKey;
}

export interface AlgInfo {
  /** WebCrypto params for importKey. */
  importAlg: Algorithm & Record<string, unknown>;
  /** WebCrypto params for sign/verify. */
  signAlg: Algorithm & Record<string, unknown>;
  /** X.509/CMS signature AlgorithmIdentifier. */
  sigAlgId: AlgorithmIdentifier;
  /** CMS digest AlgorithmIdentifier + WebCrypto digest name. */
  digestAlgId: AlgorithmIdentifier;
  digest: "SHA-256" | "SHA-384" | "SHA-512";
  /** ECDSA only: WebCrypto signs as raw r||s, X.509/CMS want DER. */
  ecdsa: boolean;
}

const NULL_PARAMS = new Uint8Array([0x05, 0x00]).buffer;
const DIGEST_OIDS = { "SHA-256": "2.16.840.1.101.3.4.2.1", "SHA-384": "2.16.840.1.101.3.4.2.2", "SHA-512": "2.16.840.1.101.3.4.2.3" };

/** Work out how to sign with a key, from its certificate's public key algorithm. */
export function algInfoFor(cert: x509.X509Certificate): AlgInfo {
  const a = cert.publicKey.algorithm as Algorithm & { namedCurve?: string };
  const mk = (importAlg: AlgInfo["importAlg"], signAlg: AlgInfo["signAlg"], sigOid: string, digest: AlgInfo["digest"], nullParams = false): AlgInfo => ({
    importAlg, signAlg, digest, ecdsa: a.name === "ECDSA",
    sigAlgId: new AlgorithmIdentifier({ algorithm: sigOid, parameters: nullParams ? NULL_PARAMS : undefined }),
    digestAlgId: new AlgorithmIdentifier({ algorithm: DIGEST_OIDS[digest] }),
  });
  switch (a.name) {
    case "ECDSA":
      if (a.namedCurve === "P-256") return mk({ name: "ECDSA", namedCurve: "P-256" }, { name: "ECDSA", hash: "SHA-256" }, "1.2.840.10045.4.3.2", "SHA-256");
      if (a.namedCurve === "P-384") return mk({ name: "ECDSA", namedCurve: "P-384" }, { name: "ECDSA", hash: "SHA-384" }, "1.2.840.10045.4.3.3", "SHA-384");
      break;
    case "Ed25519":
      // RFC 8419: Ed25519 in CMS uses SHA-512 as the message digest.
      return mk({ name: "Ed25519" }, { name: "Ed25519" }, "1.3.101.112", "SHA-512");
    case "RSASSA-PKCS1-v1_5":
      return mk({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, { name: "RSASSA-PKCS1-v1_5" }, "1.2.840.113549.1.1.11", "SHA-256", true);
  }
  throw new Error(`Unsupported signing key: ${a.name} ${a.namedCurve ?? ""}`.trim());
}

type Bytes = ArrayBuffer | Uint8Array;
const bytes = (b: Bytes): Uint8Array => (b instanceof ArrayBuffer ? new Uint8Array(b) : b);

export async function sign(signer: Signer, data: Bytes): Promise<ArrayBuffer> {
  const info = algInfoFor(signer.cert);
  const sig = new Uint8Array(await crypto.subtle.sign(info.signAlg, signer.privateKey, toArrayBuffer(bytes(data))));
  return toArrayBuffer(info.ecdsa ? ecdsaRawToDer(sig) : sig);
}

export async function verify(cert: x509.X509Certificate, data: Bytes, signature: Bytes | { buffer: ArrayBuffer }): Promise<boolean> {
  const info = algInfoFor(cert);
  const key = await cert.publicKey.export(info.importAlg, ["verify"]);
  let sig: Uint8Array = signature instanceof ArrayBuffer || signature instanceof Uint8Array ? bytes(signature) : new Uint8Array(signature.buffer);
  if (info.ecdsa) {
    try { sig = ecdsaDerToRaw(sig, info.signAlg.hash === "SHA-384" ? 48 : 32); } catch { return false; }
  }
  return crypto.subtle.verify(info.signAlg, key, toArrayBuffer(sig), toArrayBuffer(bytes(data)));
}

/** Load a signer from the cert + PKCS#8 key PEMs the playground hands out. */
export async function signerFromPem(certPem: string, keyPem: string): Promise<Signer> {
  const cert = new x509.X509Certificate(certPem);
  const der = Buffer.from(keyPem.replace(/-----[^-]+-----|\s+/g, ""), "base64");
  const privateKey = await crypto.subtle.importKey("pkcs8", der, algInfoFor(cert).importAlg, false, ["sign"]);
  return { cert, privateKey };
}

// ---------------------------------------------------------------------------
// ECDSA signature format conversion (IEEE P1363 r||s  <->  DER Ecdsa-Sig-Value)
// ---------------------------------------------------------------------------
function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function ecdsaRawToDer(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    const v = b[i] & 0x80 ? [0, ...b.subarray(i)] : [...b.subarray(i)];
    return [0x02, ...derLen(v.length), ...v];
  };
  const half = raw.length / 2;
  const body = [...int(raw.subarray(0, half)), ...int(raw.subarray(half))];
  return new Uint8Array([0x30, ...derLen(body.length), ...body]);
}

function ecdsaDerToRaw(der: Uint8Array, size: number): Uint8Array {
  let p = 0;
  const readLen = () => {
    const b = der[p++];
    if (b < 0x80) return b;
    let n = 0;
    for (let i = 0; i < (b & 0x7f); i++) n = (n << 8) | der[p++];
    return n;
  };
  if (der[p++] !== 0x30) throw new Error("bad sig");
  readLen();
  const out = new Uint8Array(size * 2);
  for (const off of [0, size]) {
    if (der[p++] !== 0x02) throw new Error("bad sig");
    const len = readLen();
    let v = der.subarray(p, p + len);
    p += len;
    while (v.length > size && v[0] === 0) v = v.subarray(1);
    if (v.length > size) throw new Error("bad sig");
    out.set(v, off + size - v.length);
  }
  return out;
}

export function toArrayBuffer(u: Uint8Array): ArrayBuffer {
  return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
}

/** Subject key identifier of a certificate (hex): its SKI extension, else SHA-1 of the public key. */
export async function keyIdOf(cert: x509.X509Certificate): Promise<string> {
  const ski = cert.getExtension(x509.SubjectKeyIdentifierExtension);
  if (ski) return ski.keyId;
  // Same method @peculiar/x509 uses for SKI: SHA-1 of the public key bits.
  return Buffer.from(await cert.publicKey.getKeyIdentifier()).toString("hex");
}
