import { env } from "cloudflare:workers";
import { crc32 } from "node:zlib";
import { CLIENT_PHOTO_INPUT_MAX_BYTES, CLIENT_PHOTO_STORED_MAX_BYTES } from "@sob/contracts";
import { DomainError } from "../../api/src/errors";
import type { Bindings } from "./centres";

function jpegScan(input: Buffer) {
  let i = 2;
  while (i + 3 < input.length && input[i] === 0xff) {
    while (input[i] === 0xff) i++;
    const marker = input[i++];
    if (marker === 0x01) continue;
    if (i + 2 > input.length) return false;
    const length = input.readUInt16BE(i);
    if (length < 2 || i + length > input.length) return false;
    i += length;
    if (marker === 0xda) return length >= 8 && input.lastIndexOf(Buffer.from([0xff, 0xd9])) > i;
  }
  return false;
}

// Images.info omits frame counts. Invalid input and binding failures can both return 9523.
function stillRaster(input: Buffer) {
  if (input[0] === 255 && input[1] === 216) return jpegScan(input);
  if (input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    let data = false;
    for (let i = 8; i + 12 <= input.length; i += 12 + input.readUInt32BE(i)) {
      const length = input.readUInt32BE(i);
      if (i + 12 + length > input.length) return false;
      const end = i + 8 + length;
      if (crc32(input.subarray(i + 4, end)) !== input.readUInt32BE(end)) return false;
      const type = input.toString("latin1", i + 4, i + 8);
      if (i === 8 && (type !== "IHDR" || length !== 13)) return false;
      if (type === "acTL") return false;
      if (type === "IDAT" && length) data = true;
      if (type === "IEND") return data && length === 0;
    }
    return false;
  }
  if (input.toString("latin1", 0, 4) !== "RIFF" || input.toString("latin1", 8, 12) !== "WEBP")
    return false;
  const end = input.readUInt32LE(4) + 8;
  if (end > input.length) return false;
  let frame = false;
  for (let i = 12; i < end;) {
    if (i + 8 > end) return false;
    const type = input.toString("latin1", i, i + 4);
    const length = input.readUInt32LE(i + 4);
    if (i + 8 + length + (length & 1) > end) return false;
    if (type === "ANIM" || type === "ANMF") return false;
    if (type === "VP8X" && (length !== 10 || input[i + 8]! & 2)) return false;
    if (type === "VP8 " || type === "VP8L") {
      if (frame || length < (type === "VP8 " ? 10 : 5)) return false;
      if (type === "VP8 " && input.readUIntBE(i + 11, 3) !== 0x9d012a) return false;
      if (type === "VP8L" && input[i + 8] !== 0x2f) return false;
      frame = true;
    }
    i += 8 + length + (length & 1);
  }
  return frame;
}

function inputFailure(error: unknown) {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  if (error.code === 9412 || error.code === 9413 || error.code === 9520) return true;
  if (error.code !== 9523 || !(error instanceof Error)) return false;
  return /corrupt header|unsupported image format|invalid image|unable to read pixels|libpng read error|vipsjpeg:|crc error/i.test(
    error.message,
  );
}

function invalidImage() {
  return new DomainError(
    "validation_error",
    "The image could not be safely decoded within the photo limits",
  );
}

function unavailable() {
  return new DomainError("busy", "Image processing is unavailable, retry shortly");
}

export async function normalizeClientPhoto(
  base64: string,
  maxInputBytes = CLIENT_PHOTO_INPUT_MAX_BYTES,
) {
  const input = Buffer.from(base64, "base64");
  if (input.length > maxInputBytes || !stillRaster(input)) throw invalidImage();
  const images = (env as Bindings).IMAGES;
  if (!images) throw unavailable();
  let inspectingOutput = false;
  try {
    const metadata = await images.info(new Response(input).body!);
    if (
      !("width" in metadata) ||
      !["image/jpeg", "image/png", "image/webp"].includes(metadata.format) ||
      !metadata.width ||
      !metadata.height ||
      metadata.width * metadata.height > 16_000_000
    )
      throw invalidImage();
    for (const [size, quality] of [
      [1024, 82],
      [1024, 68],
      [768, 60],
    ] as const) {
      const result = await images
        .input(new Response(input).body!)
        .transform({ width: size, height: size, fit: "scale-down", background: "#ffffff" })
        .output({ format: "image/jpeg", quality, anim: false });
      const response = result.response();
      if (!response.ok) throw unavailable();
      const image = Buffer.from(await response.arrayBuffer());
      if (image.byteLength > CLIENT_PHOTO_STORED_MAX_BYTES) continue;
      inspectingOutput = true;
      const info = await images.info(new Response(image).body!);
      if (!("width" in info) || info.format !== "image/jpeg" || !info.width || !info.height)
        throw unavailable();
      return { image, width: info.width, height: info.height, bytes: image.byteLength };
    }
    throw invalidImage();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    // Sync persists validation errors. Only permanent input errors may consume a mutation ID.
    if (!inspectingOutput && inputFailure(error)) throw invalidImage();
    throw unavailable();
  }
}
