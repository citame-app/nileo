import { fiscalPlatform } from "./context";
import { ml_kem1024 as kem } from "@noble/post-quantum/ml-kem.js";
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
  randomBytes,
  hkdfSync,
  X509Certificate,
} from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  writeFile,
  readFile,
  realpath,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

const header = Buffer.from("NILEO-MLKEM1024-AES256GCM-V1\0");
const encapsulationBytes = 1568; // ML-KEM-1024, FIPS 203 table 3.
export function managedPath() {
  if (fiscalPlatform.getStore()) return "binding:salon";
  return join(
    process.env.NILEO_CERTIFICATE_DIR || join(homedir(), ".config/nileo/certificates"),
    "active.enc",
  );
}
function missing(e: unknown) {
  return (e as NodeJS.ErrnoException).code === "ENOENT";
}

async function privateFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024 || (stat.mode & 0o077) !== 0)
      throw Error("Unsafe fiscal file");
    return await file.readFile();
  } finally {
    await file.close();
  }
}

// A supplied key is read-only. Never regenerate a key while an encrypted record exists.
async function master(create: boolean) {
  const supplied = process.env.NILEO_CERTIFICATE_KEY_FILE;
  const path = resolve(
    supplied ||
      join(
        process.env.NILEO_CERTIFICATE_KEY_DIR || join(homedir(), ".local/share/nileo/fiscal"),
        "master.key",
      ),
  );
  const root = await realpath(dirname(managedPath()));
  if (!supplied) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const parent = await realpath(dirname(path));
  if (parent === root || parent.startsWith(root + sep))
    throw Error("Store the fiscal key separately");
  if (create && !supplied) {
    const temp = await mkdtemp(join(parent, ".key-"));
    try {
      const candidate = join(temp, "key");
      await writeFile(candidate, randomBytes(32), { mode: 0o600, flush: true });
      try {
        await link(candidate, path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  const key = await privateFile(path);
  if (key.length !== 32) throw Error("Invalid fiscal encryption key");
  return key;
}

// Keep independent derivation labels. The secret salt also binds writes to this installation:
// knowledge of the KEM public key alone must not permit replacement of the credential.
function envelopeKey(masterKey: Buffer, encapsulation?: Buffer) {
  const seed = Buffer.from(hkdfSync("sha512", masterKey, header, "nileo/fiscal/ml-kem-seed", 64));
  const pair = kem.keygen(seed);
  seed.fill(0);
  try {
    const { cipherText, sharedSecret } = encapsulation
      ? { cipherText: encapsulation, sharedSecret: kem.decapsulate(encapsulation, pair.secretKey) }
      : kem.encapsulate(pair.publicKey);
    try {
      return {
        cipherText,
        key: Buffer.from(hkdfSync("sha512", sharedSecret, masterKey, "nileo/fiscal/data-key", 32)),
      };
    } finally {
      sharedSecret.fill(0);
    }
  } finally {
    pair.secretKey.fill(0);
    masterKey.fill(0);
  }
}
export async function readManaged() {
  const platform = fiscalPlatform.getStore();
  if (platform) return platform.signingPem ? Buffer.from(platform.signingPem) : null;
  let data: Buffer;
  try {
    data = await privateFile(managedPath());
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
  if (
    !data.subarray(0, header.length).equals(header) ||
    data.length < header.length + encapsulationBytes + 29
  )
    throw Error("Invalid fiscal archive");
  const offset = header.length + encapsulationBytes;
  const { key } = envelopeKey(await master(false), data.subarray(header.length, offset));
  try {
    const start = offset + 12;
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(offset, start));
    decipher.setAAD(data.subarray(0, offset));
    decipher.setAuthTag(data.subarray(-16));
    const plaintext = decipher.update(data.subarray(start, -16));
    try {
      decipher.final();
      return plaintext;
    } catch (e) {
      plaintext.fill(0);
      throw e;
    }
  } finally {
    key.fill(0);
  }
}

export async function storeManaged(pem: Buffer, first: boolean) {
  if (fiscalPlatform.getStore()) throw new Error("Externally managed certificate");
  const file = managedPath();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const { key, cipherText } = envelopeKey(await master(first));
  try {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.concat([header, cipherText]));
    const encrypted = Buffer.concat([
      header,
      cipherText,
      nonce,
      cipher.update(pem),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const tmp = await mkdtemp(join(dirname(file), ".replace-"));
    try {
      const next = join(tmp, "active.enc");
      await writeFile(next, encrypted, { mode: 0o600, flush: true });
      if (first) await link(next, file);
      else await rename(next, file);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  } finally {
    key.fill(0);
    pem.fill(0);
  }
}

export async function migrateCertificate() {
  const old = join(dirname(managedPath()), "active.pem");
  let pem: Buffer;
  try {
    pem = await privateFile(old);
  } catch (e) {
    if (missing(e)) return;
    throw e;
  }
  try {
    const cert = new X509Certificate(pem);
    if (!cert.checkPrivateKey(createPrivateKey(pem))) throw Error("Invalid previous certificate");
    const current = await readManaged();
    if (!current) await storeManaged(Buffer.from(pem), true);
    const verified = current ?? (await readManaged());
    try {
      if (!verified?.equals(pem)) throw Error("Conflicting fiscal certificates");
    } finally {
      verified?.fill(0);
    }
    await rm(old);
  } finally {
    pem.fill(0);
  }
}

export function matchesFiscalCertificate(cert: X509Certificate, key: KeyObject) {
  if (!fiscalPlatform.getStore()) return cert.checkPrivateKey(key);
  // workerd can report a mismatch for a matching PKCS#8 key. Compare both public keys as SPKI.
  const spki = { format: "der", type: "spki" } as const;
  return cert.publicKey.export(spki).equals(createPublicKey(key).export(spki));
}

export async function credentials(config: { cert: string; key: string }) {
  if (config.cert !== managedPath() && config.key !== managedPath()) {
    if (fiscalPlatform.getStore()) throw new Error("File credentials unavailable");
    return { cert: await readFile(config.cert), key: await readFile(config.key) };
  }
  if (config.cert !== config.key) throw Error("Mixed fiscal credentials");
  const pem = await readManaged();
  if (!pem) throw Error("Missing fiscal certificate");
  try {
    const cert = new X509Certificate(pem);
    const key = createPrivateKey(pem);
    if (!matchesFiscalCertificate(cert, key)) throw Error("Fiscal key mismatch");
    return {
      cert: Buffer.from(cert.toString()),
      key: Buffer.from(key.export({ format: "pem", type: "pkcs8" })),
    };
  } finally {
    pem.fill(0);
  }
}
