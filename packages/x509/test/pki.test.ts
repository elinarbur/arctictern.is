import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as x509 from "@peculiar/x509";
import {
    X509_DICTIONARY_V1,
    checkCsr,
    createAttributeCertificate,
    createAuthority,
    createSignedData,
    decodeCert,
    encodeCert,
    generateKeyPair,
    issueClientCertificate,
    issuedBy,
    keyIdOf,
    normalizeDn,
    parseAttributeCertificate,
    verifyAttributeCertificate,
    verifySignedData,
    type SignerId,
} from "../src/index";

test("dictionary v1 is frozen", () => {
    // Changing this breaks every "D" string ever issued. Add a new dictionary + tag instead.
    assert.equal(createHash("sha256").update(X509_DICTIONARY_V1).digest("hex"), "3cbf3efb92fbe68e367b29cc97c1714f31e9edc07ec37b97636ebadbb5cf4a81");
});

test("attribute certificate: issue, encode, parse, verify", async () => {
    const ca = await createAuthority({ name: "CN=Test API CA", days: 30 });
    const der = await createAttributeCertificate({
        signer: { cert: ca.cert, privateKey: ca.privateKey },
        holder: { kind: "dn", value: "CN=dns-agent, O=Arctic Tern ehf." },
        attributes: [
            { type: "role", value: "dns:read" },
            { type: "role", value: "https://example.com/roles/auditor" },
            { type: "group", value: "dnsenv_1" },
            { type: "group", value: "ops" },
        ],
        minutes: 60,
        targets: ["https://arctictern.is/api"],
    });
    const back = decodeCert(encodeCert(der));
    assert.deepEqual(back, der);
    const p = parseAttributeCertificate(back);
    assert.deepEqual(p.holders, ["CN=dns-agent, O=Arctic Tern ehf."]);
    assert.deepEqual(p.roles, ["dns:read", "https://example.com/roles/auditor"]);
    assert.deepEqual(p.groups, ["dnsenv_1", "ops"]);
    assert.deepEqual(p.targets, ["https://arctictern.is/api"]);
    assert.equal(p.authorityKeyId, await keyIdOf(ca.cert));
    assert.ok(await verifyAttributeCertificate(back, ca.cert));
    const other = await createAuthority({ name: "CN=Other", days: 1 });
    assert.equal(await verifyAttributeCertificate(back, other.cert), false);
});

test("CA: issue from a CSR, then sign and verify a request with CMS", async () => {
    const ca = await createAuthority({ name: "CN=Test API CA", days: 30 });
    const keys = await generateKeyPair("ec-p256");
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
        name: "CN=client, O=Example",
        keys,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    });
    const checked = await checkCsr(csr.toString("pem"));
    assert.ok(checked.ok);
    assert.equal((await checkCsr("nonsense")).ok, false);

    const cert = await issueClientCertificate({ issuer: { cert: ca.cert, privateKey: ca.privateKey }, publicKey: checked.ok ? checked.publicKey : keys.publicKey, subject: "CN=client, O=Example", days: 10 });
    assert.ok(await issuedBy(cert, ca.cert));
    assert.equal(normalizeDn("cn=x,o=y"), "CN=x, O=y");

    const content = "x509-request/1\nGET\n/api/whoami\narctictern.is\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const der = await createSignedData({ signer: { cert, privateKey: keys.privateKey }, content, detached: true });
    const key_id = await keyIdOf(cert);
    const resolve = async (sid: SignerId) => ("subjectKeyIdentifier" in sid && sid.subjectKeyIdentifier === key_id ? cert : undefined);
    const ok = await verifySignedData(decodeCert(encodeCert(der)), { detachedContent: Buffer.from(content), resolveSigner: resolve });
    assert.ok(ok.valid && ok.signingTime && Math.abs(ok.signingTime.getTime() - Date.now()) < 5000);
    const tampered = await verifySignedData(der, { detachedContent: Buffer.from(content + "x"), resolveSigner: resolve });
    assert.deepEqual(tampered.valid ? null : tampered.reason, "digest_mismatch");
    const unknown = await verifySignedData(der, { detachedContent: Buffer.from(content), resolveSigner: async () => undefined });
    assert.deepEqual(unknown.valid ? null : unknown.reason, "unknown_signer");
});
