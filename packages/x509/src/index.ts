/**
 * @arctictern/x509: a hard fork of x509url (Kría's x509-base64-web-thing): compact URL-safe encoding of
 * certificates and other PKI DER, RFC 5755 attribute certificates and RFC 5652 CMS signed data, plus a small
 * issuing CA for Arctic Tern's API credentials.
 *
 * `reflect-metadata` has to be loaded before @peculiar/x509, so it's the first thing here.
 */
import "reflect-metadata";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(globalThis.crypto);

export * from "./x509url";
export * from "./asn1util";
export * from "./signer";
export * from "./attrcert";
export * from "./cms";
export * from "./certgen";
export * from "./ca";
export { x509 };
