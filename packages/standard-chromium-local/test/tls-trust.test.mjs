import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { chromiumTrustArgs, loadCaCertificates } from "../tls-trust.js";
import { launch, launchContext, launchPersistentContext } from "../index.js";

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

// openssl x509 -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64
const CA_PIN = "5DvfcDymBwLLoncU58dP7U2UihiKEy18+2rrSOgB1u0=";
const LEAF_PIN = "q/kjhr93NzFDzDKtoVh7bOIf59wv9lnnL0bb1NeLFNw=";

describe("custom CA trust (caCertPath)", () => {
  it("computes RFC 7469 SPKI pins for every certificate in the PEM bundle", () => {
    const single = loadCaCertificates(fixture("ca.pem"));
    assert.deepEqual(single.spkiPins, [CA_PIN]);
    assert.equal(single.certificates[0].isCA, true);
    assert.match(single.certificates[0].subject, /LC Fixture Root CA/);

    const bundle = loadCaCertificates(fixture("bundle.pem"));
    assert.deepEqual(bundle.spkiPins, [LEAF_PIN, CA_PIN]);
    assert.equal(bundle.certificates.length, 2);
    assert.equal(chromiumTrustArgs(bundle)[0], `--ignore-certificate-errors-spki-list=${LEAF_PIN},${CA_PIN}`);
    assert.deepEqual(chromiumTrustArgs(null), []);
  });

  it("validates that the path exists and contains valid X.509 PEM certificates", () => {
    assert.throws(() => loadCaCertificates(""), /non-empty path/);
    assert.throws(() => loadCaCertificates("/nonexistent/ca.pem"), /cannot read/);
    assert.throws(() => loadCaCertificates(fixture("")), /not a file/);
    assert.throws(() => loadCaCertificates(fixture("not-a-cert.txt")), /contains no PEM certificates/);
    assert.throws(() => loadCaCertificates(fixture("malformed.pem")), /not a valid X\.509 certificate/);
  });

  it("is validated by launch, launchContext and launchPersistentContext before any browser starts", async () => {
    await assert.rejects(() => launch({ caCertPath: "/nonexistent/ca.pem" }), /caCertPath: cannot read/);
    await assert.rejects(() => launchContext({ caCertPath: fixture("not-a-cert.txt") }), /no PEM certificates/);
    await assert.rejects(
      () => launchPersistentContext({ userDataDir: "/tmp/lc-unused-profile", caCertPath: fixture("malformed.pem") }),
      /not a valid X\.509 certificate/
    );
  });

  it("still rejects raw Chromium args", async () => {
    await assert.rejects(() => launch({ args: ["--ignore-certificate-errors"] }), /unsupported option "args"/);
    await assert.rejects(() => launchContext({ args: ["--ignore-certificate-errors"] }), /unsupported option "args"/);
  });
});
