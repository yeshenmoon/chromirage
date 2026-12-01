import { X509Certificate, createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import tls from "node:tls";

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * RFC 7469 pin: base64(SHA-256(DER SubjectPublicKeyInfo)) of an X.509 certificate.
 */
export function spkiPinOf(certificate) {
  const der = certificate.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("base64");
}

/**
 * Validate and parse a user-supplied PEM bundle of CA certificates.
 * Returns the PEM text, each certificate's subject/fingerprint, and the RFC 7469 SPKI pins.
 */
export function loadCaCertificates(caCertPath, label = "caCertPath") {
  if (typeof caCertPath !== "string" || !caCertPath.trim()) {
    throw new TypeError(`${label} must be a non-empty path to a PEM file`);
  }
  const path = resolve(caCertPath);
  let stats;
  try {
    stats = statSync(path);
  } catch (err) {
    throw new TypeError(`${label}: cannot read "${path}": ${err.code || err.message}`);
  }
  if (!stats.isFile()) {
    throw new TypeError(`${label}: "${path}" is not a file`);
  }
  let pem;
  try {
    pem = readFileSync(path, "utf8");
  } catch (err) {
    throw new TypeError(`${label}: cannot read "${path}": ${err.code || err.message}`);
  }
  const blocks = pem.match(PEM_BLOCK) || [];
  if (blocks.length === 0) {
    throw new TypeError(`${label}: "${path}" contains no PEM certificates (-----BEGIN CERTIFICATE-----)`);
  }
  const certificates = [];
  for (const [index, block] of blocks.entries()) {
    let cert;
    try {
      cert = new X509Certificate(block);
    } catch (err) {
      throw new TypeError(`${label}: certificate #${index + 1} in "${path}" is not a valid X.509 certificate: ${err.message}`);
    }
    certificates.push({
      subject: cert.subject.replace(/\n/g, ", "),
      issuer: cert.issuer.replace(/\n/g, ", "),
      isCA: Boolean(cert.ca),
      validTo: cert.validTo,
      fingerprint256: cert.fingerprint256,
      spkiPin: spkiPinOf(cert),
    });
  }
  const spkiPins = [...new Set(certificates.map(item => item.spkiPin))];
  return {
    path,
    pem: blocks.join("\n") + "\n",
    certificates,
    spkiPins,
  };
}

/**
 * Chromium launch args that ignore certificate errors only for chains containing one of the
 * user-supplied certificates' public keys. Never used for user-supplied raw `args`.
 */
export function chromiumTrustArgs(trust) {
  if (!trust || !trust.spkiPins?.length) return [];
  return [`--ignore-certificate-errors-spki-list=${trust.spkiPins.join(",")}`];
}

/** Public, JSON-safe description of the active custom CA trust configuration. */
export function describeCaTrust(trust) {
  if (!trust) return null;
  return {
    path: trust.path,
    certificateCount: trust.certificates.length,
    spkiPins: [...trust.spkiPins],
    certificates: trust.certificates.map(item => ({ ...item })),
  };
}

/** Node `ca` option: default roots plus the custom PEM bundle. */
export function nodeCaList(trust) {
  if (!trust) return undefined;
  return [...tls.rootCertificates, trust.pem];
}
