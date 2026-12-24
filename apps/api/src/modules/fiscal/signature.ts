import { credentials as loadCredentials, matchesFiscalCertificate } from "./vault";
import { createPrivateKey, X509Certificate } from "node:crypto";

import { DOMImplementation, DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { Application, Parse, SignedXml, setNodeDependencies } from "xadesjs";
import xpath from "xpath";

setNodeDependencies({ DOMImplementation, DOMParser, XMLSerializer, xpath });
Application.setEngine("Bun", globalThis.crypto);

export async function loadSigningCredential(config: { cert: string; key: string }) {
  const material = await loadCredentials(config);
  try {
    const certificate = new X509Certificate(material.cert);
    const key = createPrivateKey(material.key);
    if (
      key.asymmetricKeyType !== "rsa" ||
      (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      !matchesFiscalCertificate(certificate, key) ||
      Date.parse(certificate.validFrom) > Date.now() ||
      Date.parse(certificate.validTo) < Date.now()
    )
      throw Error("Invalid fiscal signing credential");
    return { certificate, key };
  } finally {
    material.key.fill(0);
  }
}

export async function signFiscalXml(source: string, config: { cert: string; key: string }) {
  const { certificate, key } = await loadSigningCredential(config);
  const der = certificate.raw.toString("base64");
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(key.export({ format: "der", type: "pkcs8" })),
    algorithm,
    false,
    ["sign"],
  );
  const doc = Parse(source);
  const signed = new SignedXml();
  await signed.Sign(algorithm, privateKey, doc, {
    x509: [der],
    signingCertificateV2: { certificate: der, digestAlgorithm: "SHA-256" },
    references: [{ uri: "", hash: "SHA-256", transforms: ["enveloped"] }],
  });
  return signed.toString();
}
