import { createPrivateKey, X509Certificate } from "node:crypto";
import { writeSync, closeSync } from "node:fs";
import { readManaged, storeManaged } from "./vault";
import { DomainError } from "../../errors";
function describe(cert: X509Certificate) {
  return { expires: new Date(cert.validTo).toISOString(), fingerprint: cert.fingerprint256 };
}
export async function certificateInfo() {
  const pem = await readManaged();
  if (!pem) return null;
  try {
    return describe(new X509Certificate(pem));
  } finally {
    pem.fill(0);
  }
}
async function unpackCertificate(
  bytes: Uint8Array,
  password: string,
  legacy = false,
): Promise<string> {
  // Separate pipes keep both the original archive and the password off disk and argv.
  const proc = Bun.spawn(
    ["openssl", "pkcs12", ...(legacy ? ["-legacy"] : []), "-nodes", "-clcerts", "-passin", "fd:3"],
    {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH },
      signal: AbortSignal.timeout(10000),
    },
  );
  const passFd = proc.stdio[3];
  if (typeof passFd !== "number") throw Error();
  const pass = Buffer.from(password + "\n");
  try {
    if (writeSync(passFd, pass) !== pass.length) throw Error();
  } finally {
    pass.fill(0);
    closeSync(passFd);
  }
  proc.stdin.write(bytes);
  await proc.stdin.end();
  const [raw, error, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code === 0) return raw;
  // Some macOS Keychain exports wrap the public certificates with RC2-40.
  // Scope the legacy provider to that import process only.
  if (!legacy && error.includes("unsupported") && error.includes("RC2-40-CBC"))
    return unpackCertificate(bytes, password, true);
  throw Error();
}

export async function importCertificate(
  bytes: Uint8Array,
  password: string,
  expected: string | null,
) {
  if (!bytes.length || bytes.length > 262144 || password.length > 1024 || /[\r\n\0]/.test(password))
    throw new DomainError("validation_error", "Invalid certificate input");
  try {
    const raw = await unpackCertificate(bytes, password);
    if (raw.split("BEGIN CERTIFICATE").length !== 2 || raw.split("BEGIN PRIVATE KEY").length !== 2)
      throw Error();
    const cert = new X509Certificate(raw);
    const key = createPrivateKey(raw);
    if (
      cert.ca ||
      !cert.checkPrivateKey(key) ||
      key.asymmetricKeyType !== "rsa" ||
      (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048 ||
      Date.parse(cert.validFrom) > Date.now() ||
      Date.parse(cert.validTo) <= Date.now()
    )
      throw Error();
    if (((await certificateInfo())?.fingerprint ?? null) !== expected) throw Error();
    await storeManaged(
      Buffer.from(cert.toString() + "\n" + key.export({ type: "pkcs8", format: "pem" })),
      expected === null,
    );
    return describe(cert);
  } catch {
    throw new DomainError("validation_error", "Certificate import failed");
  } finally {
    bytes.fill(0);
  }
}
