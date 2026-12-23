import { env } from "cloudflare:workers";
import { CLIENT_PHOTO_INPUT_MAX_BYTES, CLIENT_PHOTO_STORED_MAX_BYTES } from "@sob/contracts";
import { DomainError } from "../../api/src/errors";
import type { Bindings } from "./centres";

export async function normalizeClientPhoto(
  base64: string,
  maxInputBytes = CLIENT_PHOTO_INPUT_MAX_BYTES,
) {
  const images = (env as Bindings).IMAGES;
  if (!images)
    throw new DomainError("invalid_state", "Configure an Images binding before uploading photos");
  try {
    const input = Buffer.from(base64, "base64");
    if (!input.length || input.length > maxInputBytes) throw new Error();
    const metadata = await images.info(new Response(input).body!);
    if (
      !("width" in metadata) ||
      !["image/jpeg", "image/png", "image/webp"].includes(metadata.format) ||
      metadata.width * metadata.height > 16_000_000
    )
      throw new Error();
    for (const [size, quality] of [
      [1024, 82],
      [1024, 68],
      [768, 60],
    ] as const) {
      const result = await images
        .input(new Response(input).body!)
        .transform({ width: size, height: size, fit: "scale-down", background: "#ffffff" })
        .output({ format: "image/jpeg", quality, anim: false });
      const image = Buffer.from(await result.response().arrayBuffer());
      if (image.byteLength > CLIENT_PHOTO_STORED_MAX_BYTES) continue;
      const info = await images.info(new Response(image).body!);
      if (!("width" in info) || info.format !== "image/jpeg") throw new Error();
      return { image, width: info.width, height: info.height, bytes: image.byteLength };
    }
    throw new Error();
  } catch {
    throw new DomainError(
      "validation_error",
      "The image could not be safely decoded within the photo limits",
    );
  }
}
