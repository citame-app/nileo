import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * Requests to addresses the owner typed in (calendar feeds, other centres of the chain) and the
 * secrets they carry. Only public https addresses are reached, checked again on every redirect.
 */

export type Lookup = (host: string) => Promise<string[]>;
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const nonPublic = new BlockList();
for (const [ip, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  nonPublic.addSubnet(ip, prefix, "ipv4");
for (const [ip, prefix] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  nonPublic.addSubnet(ip, prefix, "ipv6");

export const isPublicAddress = (address: string): boolean => {
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) is judged by its IPv4 part.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1]) return isPublicAddress(mapped[1]);
  const family = isIP(address);
  return family !== 0 && !nonPublic.check(address, family === 4 ? "ipv4" : "ipv6");
};

export const systemLookup: Lookup = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/** The address as a URL when it is https on a public host name, otherwise null. */
export function publicHttpsUrl(input: string): URL | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !host.includes(".") ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (isIP(host) !== 0 && !isPublicAddress(host))
  )
    return null;
  url.hash = "";
  return url;
}

/** Whether every address the host resolves to is public. */
export async function resolvesPublic(
  url: URL,
  lookup: Lookup,
): Promise<"public" | "not_public" | "unreachable"> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await lookup(host);
  } catch {
    return "unreachable";
  }
  return addresses.length && addresses.every(isPublicAddress) ? "public" : "not_public";
}

/** The body as text, or null once it grows past `maxBytes`. */
export async function readCapped(response: Response, maxBytes: number) {
  const bytes = await readCappedBytes(response, maxBytes);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

export async function readCappedBytes(response: Response, maxBytes: number) {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** A key of its own per use, derived from the auth secret. */
export interface SealPurpose {
  salt: string;
  info: string;
}

const sealKey = (secret: string, { salt, info }: SealPurpose) =>
  Buffer.from(hkdfSync("sha256", secret, salt, info, 32));

export function sealText(secret: string, purpose: SealPurpose, text: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(secret, purpose), nonce);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return ["v1", nonce, data, cipher.getAuthTag()]
    .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
    .join(".");
}

export function openText(secret: string, purpose: SealPurpose, sealed: string) {
  const [version, nonce, data, tag] = sealed.split(".");
  if (version !== "v1" || !nonce || !data || !tag) throw new Error("Unreadable sealed value");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    sealKey(secret, purpose),
    Buffer.from(nonce, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
