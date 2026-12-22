import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { HookTestResult } from "@sob/contracts";
import type { AppDeps } from "../../app";
import { DomainError } from "../../errors";
import {
  type Fetch,
  openText,
  publicHttpsUrl,
  readCapped,
  resolvesPublic,
  sealText,
  systemLookup,
} from "../../outbound";

const PURPOSE = { salt: "citame-payment-hooks", info: "signing-secret-v1" };
const MAX_REPLY_BYTES = 16 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 300;

export type HookDeps = Pick<AppDeps, "db" | "config" | "hookFetch" | "hookLookup" | "now">;

export const newHookSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;
export const sealHookSecret = (deps: HookDeps, secret: string) =>
  sealText(deps.config.auth.secret, PURPOSE, secret);
export const openHookSecret = (deps: HookDeps, sealed: string) =>
  openText(deps.config.auth.secret, PURPOSE, sealed);

/** Public https only, unless the installation allows devices of its own network. */
function hookUrl(input: string, allowPrivate: boolean): URL | null {
  if (!allowPrivate) return publicHttpsUrl(input);
  try {
    const url = new URL(input.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    // Link-local addresses hold cloud credentials, never a payment device.
    if (/^(169\.254\.|\[fe[89ab])/i.test(url.hostname)) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

export function requireHookUrl(deps: HookDeps, input: string) {
  const url = hookUrl(input, deps.config.paymentHooksAllowPrivate);
  if (!url)
    throw new DomainError(
      "validation_error",
      "The address must be a public https address without user or password",
    );
  return url.toString();
}

const digest = (secret: string, timestamp: number | string, body: string) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, in both directions. */
export function signHook(secret: string, body: string, now = new Date()) {
  const timestamp = Math.floor(now.getTime() / 1000);
  return `t=${timestamp},v1=${digest(secret, timestamp, body).toString("hex")}`;
}

export function verifyHook(
  secret: string,
  body: string,
  header: string | null | undefined,
  now = new Date(),
) {
  const match = /^t=(\d{1,12}),v1=([\da-f]{64})$/.exec(header?.trim() ?? "");
  if (!match?.[1] || !match[2]) return false;
  if (Math.abs(now.getTime() / 1000 - Number(match[1])) > SIGNATURE_TOLERANCE_SECONDS) return false;
  return timingSafeEqual(digest(secret, match[1], body), Buffer.from(match[2], "hex"));
}

export type HookReply = HookTestResult & { body: string | null };

/** Sends one signed event. Never throws and never follows a redirect. */
export async function sendHook(
  deps: HookDeps,
  target: { url: string; sealedSecret: string },
  event: { id: string; type: string; createdAt: Date; data: unknown },
  timeoutMs: number,
): Promise<HookReply> {
  const failure = (error: HookReply["error"], status: number | null = null): HookReply => ({
    ok: false,
    status,
    error,
    body: null,
  });
  const url = hookUrl(target.url, deps.config.paymentHooksAllowPrivate);
  if (!url) return failure("not_public");
  if (!deps.config.paymentHooksAllowPrivate) {
    const reach = await resolvesPublic(url, deps.hookLookup ?? systemLookup);
    if (reach !== "public") return failure(reach);
  }
  const body = JSON.stringify({
    id: event.id,
    type: event.type,
    createdAt: event.createdAt.toISOString(),
    data: event.data,
  });
  const send: Fetch = deps.hookFetch ?? fetch;
  try {
    const response = await send(url.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "user-agent": "Nileo-Hooks/1",
        "x-nileo-event": event.type,
        "x-nileo-delivery": event.id,
        "x-nileo-signature": signHook(openHookSecret(deps, target.sealedSecret), body),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readCapped(response, MAX_REPLY_BYTES);
    return response.ok
      ? { ok: true, status: response.status, error: null, body: text }
      : failure("http", response.status);
  } catch (error) {
    return failure(
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable",
    );
  }
}

export const testResult = ({ ok, status, error }: HookReply): HookTestResult => ({
  ok,
  status,
  error,
});
