/**
 * Arctic Tern additions: a small issuing CA. Creates the CA itself, checks certificate signing requests, and
 * issues client certificates (for mTLS and signed requests) for a public key, whether generated here or taken
 * from a CSR, so the private key never has to leave the client.
 */
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { algorithmFor, type KeyType } from "./certgen";
import { algInfoFor, type Signer } from "./signer";

x509.cryptoProvider.set(globalThis.crypto);

const DAY = 86_400_000;
/** Second precision, so notBefore/notAfter round-trip through the certificate exactly. */
const whole = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);

/** PKCS#8 PEM for a private key. */
export async function privateKeyPem(key: CryptoKey): Promise<string> {
  const b64 = Buffer.from(await crypto.subtle.exportKey("pkcs8", key)).toString("base64");
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

export async function generateKeyPair(keyType: KeyType): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(algorithmFor(keyType).gen, true, ["sign", "verify"])) as CryptoKeyPair;
}

/** A 16-byte random serial, positive and minimally encoded; returned as hex. */
export function randomSerialHex(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[0] &= 0x7f;
  if (b[0] === 0) b[0] = 1;
  return Buffer.from(b).toString("hex");
}

/** A self-signed CA for issuing client and attribute certificates. */
export async function createAuthority(opts: { name: string; days: number; keyType?: KeyType }) {
  const keyType = opts.keyType ?? "ec-p256";
  const keys = await generateKeyPair(keyType);
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerialHex(),
    name: opts.name,
    notBefore: whole(now - 60_000),
    notAfter: whole(now + opts.days * DAY),
    keys,
    signingAlgorithm: algorithmFor(keyType).sign,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign | x509.KeyUsageFlags.digitalSignature, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  return { cert, privateKey: keys.privateKey, keyPem: await privateKeyPem(keys.privateKey) };
}

export type CsrCheck =
  | { ok: true; subject: string; publicKey: x509.PublicKey; keyAlgorithm: string }
  | { ok: false; reason: "unreadable" | "bad_signature" | "unsupported_key" };

/** Reads a PEM (or base64 DER) PKCS#10 request and checks it's signed by the key it carries. */
export async function checkCsr(input: string): Promise<CsrCheck> {
  let csr: x509.Pkcs10CertificateRequest;
  try {
    csr = new x509.Pkcs10CertificateRequest(input.trim());
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  try {
    if (!(await csr.verify())) return { ok: false, reason: "bad_signature" };
  } catch {
    return { ok: false, reason: "unsupported_key" };
  }
  const a = csr.publicKey.algorithm as Algorithm & { namedCurve?: string; modulusLength?: number };
  const keyAlgorithm = [a.name, a.namedCurve ?? (a.modulusLength ? String(a.modulusLength) : "")].filter(Boolean).join(" ");
  return { ok: true, subject: csr.subject, publicKey: csr.publicKey, keyAlgorithm };
}

/** A client certificate (TLS client auth + digital signatures) for `publicKey`, signed by `issuer`. */
export async function issueClientCertificate(opts: {
  issuer: Signer;
  publicKey: x509.PublicKey | CryptoKey;
  subject: string;
  days: number;
  serialHex?: string;
}): Promise<x509.X509Certificate> {
  const now = Date.now();
  return x509.X509CertificateGenerator.create({
    serialNumber: opts.serialHex ?? randomSerialHex(),
    subject: opts.subject,
    issuer: opts.issuer.cert.subject,
    notBefore: whole(now - 60_000),
    notAfter: whole(Math.min(now + opts.days * DAY, opts.issuer.cert.notAfter.getTime())),
    publicKey: opts.publicKey,
    signingKey: opts.issuer.privateKey,
    signingAlgorithm: algInfoFor(opts.issuer.cert).signAlg,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.clientAuth]),
      await x509.SubjectKeyIdentifierExtension.create(opts.publicKey),
      await x509.AuthorityKeyIdentifierExtension.create(opts.issuer.cert),
    ],
  });
}

/** RFC 9336 id-kp-documentSigning. */
export const EKU_DOCUMENT_SIGNING = "1.3.6.1.5.5.7.3.36";

/**
 * A document signing certificate for `publicKey`, signed by `issuer`: keyUsage digitalSignature + nonRepudiation,
 * EKU documentSigning (RFC 9336) and emailProtection (so `openssl cms -verify` and S/MIME tools accept it without
 * `-purpose any`). An email address, if given, goes in the subjectAltName.
 */
export async function issueDocumentSigningCertificate(opts: {
  issuer: Signer;
  publicKey: x509.PublicKey | CryptoKey;
  subject: string;
  email?: string;
  days: number;
  serialHex?: string;
}): Promise<x509.X509Certificate> {
  const now = Date.now();
  const extensions: x509.Extension[] = [
    new x509.BasicConstraintsExtension(false, undefined, true),
    new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.nonRepudiation, true),
    new x509.ExtendedKeyUsageExtension([EKU_DOCUMENT_SIGNING, x509.ExtendedKeyUsage.emailProtection]),
    await x509.SubjectKeyIdentifierExtension.create(opts.publicKey),
    await x509.AuthorityKeyIdentifierExtension.create(opts.issuer.cert),
  ];
  if (opts.email) extensions.push(new x509.SubjectAlternativeNameExtension([{ type: "email", value: opts.email }]));
  return x509.X509CertificateGenerator.create({
    serialNumber: opts.serialHex ?? randomSerialHex(),
    subject: opts.subject,
    issuer: opts.issuer.cert.subject,
    notBefore: whole(now - 60_000),
    notAfter: whole(Math.min(now + opts.days * DAY, opts.issuer.cert.notAfter.getTime())),
    publicKey: opts.publicKey,
    signingKey: opts.issuer.privateKey,
    signingAlgorithm: algInfoFor(opts.issuer.cert).signAlg,
    extensions,
  });
}

/** Whether `cert` was signed by `issuer` (signature only; dates are the caller's business). */
export async function issuedBy(cert: x509.X509Certificate, issuer: x509.X509Certificate): Promise<boolean> {
  try {
    return await cert.verify({ publicKey: issuer.publicKey, signatureOnly: true });
  } catch {
    return false;
  }
}

/** RFC 4514 escaping for a value in a DN string. */
export const dnEscape = (v: string) => v.replace(/([,+"\\<>;=])/g, "\\$1").replace(/^([ #])/, "\\$1").replace(/ $/, "\\ ");

/** Parses and re-serialises a DN ("CN=x, O=y"); null if it isn't one. */
export function normalizeDn(dn: string): string | null {
  try {
    // Attribute types are case-insensitive ("cn=x"), but the parser only knows the upper-case names.
    const upper = dn.trim().replace(/(^|(?<!\\)[,+]\s*)([A-Za-z][A-Za-z0-9-]*)(?==)/g, (_m, sep: string, type: string) => sep + type.toUpperCase());
    const name = new x509.Name(upper);
    return name.toJSON().length ? name.toString() : null;
  } catch {
    return null;
  }
}

/** DER -> PEM with the given label ("CERTIFICATE", "ATTRIBUTE CERTIFICATE", ...). */
export const toPem = (der: Uint8Array, label: string) =>
  `-----BEGIN ${label}-----\n${Buffer.from(der).toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;

/** All PEM blocks with this label in a bundle, as DER. */
export const pemBlocks = (text: string, label = "CERTIFICATE"): Buffer[] =>
  [...text.matchAll(new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`, "g"))].map((m) => Buffer.from(m[1].replace(/\s+/g, ""), "base64"));

/**
 * A key pair and a certificate signing request for a CA that someone else (your own root) will sign. The request
 * asks for CA rights: basicConstraints cA (path length 0) and keyCertSign/cRLSign.
 */
export async function createCaRequest(opts: { name: string; keyType?: KeyType }) {
  const keyType = opts.keyType ?? "ec-p256";
  const keys = await generateKeyPair(keyType);
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: opts.name,
    keys,
    signingAlgorithm: algorithmFor(keyType).sign,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign | x509.KeyUsageFlags.digitalSignature, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
  return { csr, privateKey: keys.privateKey, keyPem: await privateKeyPem(keys.privateKey) };
}

/** Whether two public keys are the same (compares their SubjectPublicKeyInfo). */
export async function sameKey(a: x509.PublicKey, b: x509.PublicKey) {
  return Buffer.from(a.rawData).equals(Buffer.from(b.rawData));
}
