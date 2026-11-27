import "reflect-metadata";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(globalThis.crypto);

export const KEY_TYPES = ["ec-p256", "ec-p384", "ed25519", "rsa-2048", "rsa-4096"] as const;
export type KeyType = (typeof KEY_TYPES)[number];

export interface GenerateOptions {
  keyType: KeyType;
  commonName: string;
  organization?: string;
  dnsNames?: string[];
  days?: number;
  /** Add the usual leaf-cert extensions (basicConstraints, keyUsage, EKU, SAN, SKI). */
  extensions?: boolean;
}

export function algorithmFor(keyType: KeyType): { gen: Algorithm & Record<string, unknown>; sign: Algorithm & Record<string, unknown> } {
  switch (keyType) {
    case "ec-p256": return { gen: { name: "ECDSA", namedCurve: "P-256" }, sign: { name: "ECDSA", hash: "SHA-256" } };
    case "ec-p384": return { gen: { name: "ECDSA", namedCurve: "P-384" }, sign: { name: "ECDSA", hash: "SHA-384" } };
    case "ed25519": return { gen: { name: "Ed25519" }, sign: { name: "Ed25519" } };
    case "rsa-2048":
    case "rsa-4096": {
      const rsa = {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: keyType === "rsa-2048" ? 2048 : 4096,
      };
      return { gen: rsa, sign: rsa };
    }
  }
}

/** RFC 4514 escaping for the few characters that matter in a DN string. */
const dnEscape = (v: string) => v.replace(/([,+"\\<>;=])/g, "\\$1").replace(/^([ #])/, "\\$1").replace(/ $/, "\\ ");

export async function generateSelfSigned(opts: GenerateOptions): Promise<{ certPem: string; keyPem: string }> {
  const { gen, sign } = algorithmFor(opts.keyType);
  const keys = (await crypto.subtle.generateKey(gen, true, ["sign", "verify"])) as CryptoKeyPair;

  const name = [`CN=${dnEscape(opts.commonName)}`];
  if (opts.organization) name.push(`O=${dnEscape(opts.organization)}`);

  const notBefore = new Date();
  const notAfter = new Date(notBefore.getTime() + (opts.days ?? 90) * 86_400_000);

  const extensions: x509.Extension[] = [];
  if (opts.extensions ?? true) {
    const dns = opts.dnsNames?.length ? opts.dnsNames : [opts.commonName];
    extensions.push(
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth, x509.ExtendedKeyUsage.clientAuth]),
      new x509.SubjectAlternativeNameExtension(dns.map((value) => ({ type: "dns" as const, value }))),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    );
  }

  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    name: name.join(", "),
    notBefore,
    notAfter,
    keys,
    signingAlgorithm: sign,
    extensions,
  });

  const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  const keyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;

  return { certPem: cert.toString("pem"), keyPem };
}
