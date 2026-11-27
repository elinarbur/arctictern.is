import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeCert, encodeCertDetailed, decodeCert, decodeCertToPem, toDer } from "../src/x509url";
import { generateSelfSigned, KEY_TYPES } from "../src/certgen";

for (const keyType of KEY_TYPES) {
  test(`round-trips a ${keyType} cert and beats plain base64`, async () => {
    const { certPem } = await generateSelfSigned({ keyType, commonName: "roundtrip.example.com", organization: "Test Org" });
    const der = toDer(certPem);
    const r = encodeCertDetailed(certPem);

    assert.match(r.encoded, /^[RDB][A-Za-z0-9_-]+$/);
    assert.deepEqual(decodeCert(r.encoded), der);
    assert.equal(decodeCertToPem(r.encoded).trim(), certPem.replace(/\r\n/g, "\n").trim());
    assert.ok(r.encoded.length < r.plainBase64Chars, `${r.encoded.length} >= ${r.plainBase64Chars}`);
    console.log(`  ${keyType.padEnd(9)} DER ${r.derBytes}B  base64 ${r.plainBase64Chars}  ->  ${r.encoded.length} (${r.method})  candidates ${JSON.stringify(r.candidates)}`);
  });
}

test("accepts DER bytes and bare base64", async () => {
  const { certPem } = await generateSelfSigned({ keyType: "ec-p256", commonName: "x" });
  const der = toDer(certPem);
  assert.equal(encodeCert(der), encodeCert(certPem));
  assert.equal(encodeCert(der.toString("base64")), encodeCert(certPem));
});

test("rejects garbage", () => {
  assert.throws(() => decodeCert("Xabc"), /Unknown encoding tag/);
  assert.throws(() => decodeCert("Rabc!"), /base64url/);
  assert.throws(() => decodeCert("RAAAA"), /DER/);
  assert.throws(() => toDer("not a cert!"), /not PEM/);
});
