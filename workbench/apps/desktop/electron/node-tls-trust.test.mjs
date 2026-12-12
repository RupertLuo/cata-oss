import assert from "node:assert/strict";
import test from "node:test";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { initializeNodeTlsTrust } from "./node-tls-trust.mjs";

for (const system of [["enterprise-ca", "public-ca"], []]) {
  test(`preserves default CAs when system CA count is ${system.length}`, () => {
    const defaults = Object.freeze(["public-ca", "extra-ca"]);
    const reads = [];
    const writes = [];
    const tls = {
      getCACertificates(type) {
        reads.push(type);
        return type === "default" ? defaults : system;
      },
      setDefaultCACertificates(certs) { writes.push(certs); },
    };

    assert.equal(initializeNodeTlsTrust(tls), true);
    assert.deepEqual(reads, ["default", "system"]);
    // Node owns deduplication; preserve every existing source, including extra CAs.
    assert.deepEqual(writes, [[...defaults, ...system]]);
  });
}

for (const failure of ["default", "system", "set"]) {
  test(`CA ${failure} failure returns a safe fallback without exposing certificate data`, () => {
    const writes = [];
    const tls = {
      getCACertificates(type) {
        if (type === failure) throw new Error("private customer CA subject");
        return [type];
      },
      setDefaultCACertificates(certs) {
        writes.push(certs);
        throw new Error("private certificate PEM");
      },
    };

    assert.equal(initializeNodeTlsTrust(tls), false);
    assert.equal(writes.length, failure === "set" ? 1 : 0);
  });
}

test("a runtime without the CA API preserves startup", () => {
  assert.equal(initializeNodeTlsTrust({}), false);
});

test("real Node CA installation retains certificate identities after PEM normalization", (context) => {
  const original = tls.getCACertificates("default");
  context.after(() => tls.setDefaultCACertificates(original));
  const additional = tls.rootCertificates[0];
  assert.equal(initializeNodeTlsTrust({
    getCACertificates: (type) => type === "system" ? [additional] : original,
    setDefaultCACertificates: tls.setDefaultCACertificates,
  }), true);
  const fingerprints = new Set(tls.getCACertificates("default")
    .map(cert => new X509Certificate(cert).fingerprint256));
  for (const cert of [...original, additional]) {
    assert.ok(fingerprints.has(new X509Certificate(cert).fingerprint256));
  }
});

test("real Node certificate parse failure leaves the default trust store intact", (context) => {
  const original = tls.getCACertificates("default");
  context.after(() => tls.setDefaultCACertificates(original));
  assert.equal(initializeNodeTlsTrust({
    getCACertificates: (type) => type === "system"
      ? ["-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----"]
      : original,
    setDefaultCACertificates: tls.setDefaultCACertificates,
  }), false);
  assert.deepEqual(tls.getCACertificates("default"), original);
});
