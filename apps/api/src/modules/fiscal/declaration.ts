import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

export async function fiscalDeclaration() {
  const path = process.env.NILEO_DECLARATION_PDF;
  const version = process.env.NILEO_FISCAL_VERSION;
  const expected = process.env.NILEO_DECLARATION_SHA256;
  if (!path || !version || !expected || !/^[a-f0-9]{64}$/.test(expected)) return null;
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > 10 * 1024 * 1024) return null;
    const data = await readFile(path);
    if (
      data.subarray(0, 5).toString() !== "%PDF-" ||
      createHash("sha256").update(data).digest("hex") !== expected
    )
      return null;
    return { version, data: new Uint8Array(data) };
  } catch {
    return null;
  }
}
