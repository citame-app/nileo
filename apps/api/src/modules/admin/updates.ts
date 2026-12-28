import type { Handler } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../auth/principal";
import type { AppConfig } from "../../config";
import { DomainError } from "../../errors";
import { errorBody, parseOrThrow, readJson } from "../../http";

const version = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const channel = z.enum(["manual", "stable", "main"]).optional();
const installed = z.union([version, z.string().regex(/^sha-[0-9a-f]{40}$/)]);
const hour = z.number().int().min(0).max(23);
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("check") }),
  z.strictObject({ action: z.literal("install"), version, backup: z.boolean() }),
  z.strictObject({ action: z.literal("schedule"), automatic: z.boolean(), hour, channel }),
]);
const status = z.object({
  enabled: z.literal(true),
  provider: z.string().min(1),
  channel,
  mainSupported: z.boolean().optional(),
  current: installed,
  latest: installed.nullable(),
  phase: z.enum([
    "idle",
    "available",
    "backup",
    "deploying",
    "verifying",
    "rollback",
    "failed",
    "complete",
  ]),
  automatic: z.boolean(),
  hour,
  backup: z.boolean(),
  error: z.string().nullable(),
});

export function updates(config: AppConfig["updates"]): Handler<AppEnv> {
  return async (c) => {
    c.header("cache-control", "private, no-store");
    if (!c.get("browserSessionId")) throw new DomainError("forbidden", "Browser session required");
    const post = c.req.method === "POST";
    if (post && !c.req.header("origin")) throw new DomainError("forbidden", "Origin required");
    if (!config) {
      if (post) throw new DomainError("not_found", "Updates disabled");
      return c.json({ enabled: false });
    }
    if (post && !/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
      throw new DomainError("validation_error", "Expected JSON");
    const body = post ? JSON.stringify(parseOrThrow(command, await readJson(c))) : undefined;
    try {
      const response = await fetch(config.endpoint, {
        method: post ? "POST" : "GET",
        headers: { authorization: "Bearer " + config.token, "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 409)
          return c.json(errorBody("invalid_state", "Update conflict"), 409);
        if (response.status === 429)
          return c.json(errorBody("rate_limited", "Too many requests"), 429);
        throw new Error("Updater unavailable");
      }
      const result = status.parse(await response.json());
      if (
        Object.values(result).some(
          (value) => typeof value === "string" && value.includes(config.token),
        )
      )
        throw new Error("Invalid updater response");
      return c.json(result);
    } catch {
      return c.json(errorBody("internal_error", "Updater unavailable"), 502);
    }
  };
}
