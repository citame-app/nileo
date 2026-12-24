import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { check, decodeUtf8, pageBytes, TransferError } from "./format";
import { consume, type Sink, type Snapshot } from "./stream";

const magic = Buffer.from("NILEO1\n");
const maxFrame = pageBytes + 65536;

export function archiveKey(value: string) {
  const key = Buffer.from(value, "base64");
  check(key.length === 32 && key.toString("base64") === value, "invalid_archive_key");
  return key;
}

function aad(header: Buffer, index: number) {
  const data = Buffer.alloc(header.length + 8);
  header.copy(data);
  data.writeBigUInt64BE(BigInt(index), header.length);
  return data;
}

async function readExactly(file: FileHandle, size: number) {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, null);
    check(bytesRead > 0, "truncated_archive");
    offset += bytesRead;
  }
  return bytes;
}

export async function* readArchive(path: string, key: Buffer): AsyncGenerator<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    check(stat.isFile() && (stat.mode & 0o077) === 0, "private_file_required");
    const header = await readExactly(file, magic.length + 16);
    check(header.subarray(0, magic.length).equals(magic), "unsupported_archive");
    let offset = header.length;
    let index = 0;
    while (offset < stat.size) {
      const size = (await readExactly(file, 4)).readUInt32BE();
      check(size > 28 && size <= maxFrame, "invalid_frame_size");
      const frame = await readExactly(file, size);
      const decipher = createDecipheriv("aes-256-gcm", key, frame.subarray(0, 12));
      decipher.setAAD(aad(header, index++));
      decipher.setAuthTag(frame.subarray(-16));
      const bytes = Buffer.concat([decipher.update(frame.subarray(12, -16)), decipher.final()]);
      offset += size + 4;
      yield JSON.parse(decodeUtf8(bytes)) as unknown;
    }
    check((await file.stat()).size === offset, "changed_archive");
  } catch (error) {
    if (error instanceof TransferError) throw error;
    throw new TransferError("invalid_archive_or_key");
  } finally {
    await file.close();
  }
}

export async function saveArchive(
  path: string,
  key: Buffer,
  exportData: (emit: Sink) => Promise<Snapshot>,
) {
  const temporary = `${path}.${crypto.randomUUID()}.partial`;
  const file = await open(temporary, "wx", 0o600);
  try {
    const header = Buffer.concat([magic, randomBytes(16)]);
    await file.writeFile(header);
    let index = 0;
    const saved = await exportData(async (frame) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(header, index++));
      const payload = Buffer.concat([
        iv,
        cipher.update(JSON.stringify(frame)),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      check(payload.length <= maxFrame, "invalid_frame_size");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(payload.length);
      await file.writeFile(Buffer.concat([length, payload]));
    });
    await file.sync();
    const verified = await consume(readArchive(temporary, key));
    check(verified.seal.digest === saved.seal.digest, "digest_mismatch");
    // A hard link publishes the complete private file atomically and refuses an existing path.
    await link(temporary, path);
    return verified;
  } finally {
    await file.close();
    await unlink(temporary);
  }
}

export async function* verifiedArchive(path: string, key: Buffer, expected: Snapshot) {
  for await (const frame of readArchive(path, key)) {
    if (frame && typeof frame === "object" && "kind" in frame) {
      if (frame.kind === "manifest") {
        check("id" in frame && frame.id === expected.manifest.id, "changed_archive");
      } else if (frame.kind === "seal") {
        check("digest" in frame && frame.digest === expected.seal.digest, "changed_archive");
      }
    }
    yield frame;
  }
}
