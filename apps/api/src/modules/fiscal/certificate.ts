import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { DomainError } from "../../errors";

export function managedPath() {
  return join(
    process.env.NILEO_CERTIFICATE_DIR || join(homedir(), ".config/nileo/certificates"),
    "active.pem",
  );
}
function describe(cert: X509Certificate) {
  return { expires: new Date(cert.validTo).toISOString(), fingerprint: cert.fingerprint256 };
}
export async function certificateInfo() {
  try {
    return describe(new X509Certificate(await readFile(managedPath())));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export async function importCertificate(
  bytes: Uint8Array,
  password: string,
  expected: string | null,
) {
  const file = managedPath();
  const root = join(file, "..");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, ".import-"));
  try {
    const input = join(dir, "input.p12");
    await writeFile(input, bytes, { mode: 0o600 });
    const proc = Bun.spawn(
      ["openssl", "pkcs12", "-in", input, "-nodes", "-clcerts", "-passin", "stdin"],
      {
        stdin: Buffer.from(password + "\n"),
        stdout: "pipe",
        stderr: "ignore",
        signal: AbortSignal.timeout(10000),
      },
    );
    const raw = await new Response(proc.stdout).text();
    if (
      (await proc.exited) !== 0 ||
      raw.split("BEGIN CERTIFICATE").length !== 2 ||
      raw.split("BEGIN PRIVATE KEY").length !== 2
    )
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
    const pem = cert.toString() + "\n" + key.export({ type: "pkcs8", format: "pem" });
    const next = join(dir, "next.pem");
    await writeFile(next, pem, { mode: 0o600 });
    if (((await certificateInfo())?.fingerprint ?? null) !== expected) throw Error();
    await rename(next, file);
    return describe(cert);
  } catch {
    throw new DomainError("validation_error", "Certificate import failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
