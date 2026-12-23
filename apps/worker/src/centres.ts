import { syncGenerationSchema } from "@sob/contracts";
import { z } from "zod";
import { loadConfig } from "../../api/src/config";

const centre = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  origin: z.url().refine((text) => {
    const url = new URL(text);
    return (
      url.origin === text &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  }),
  generation: syncGenerationSchema,
  mode: z.enum(["active", "maintenance"]),
});

export type Centre = z.infer<typeof centre>;
export interface Bindings {
  SALONS: DurableObjectNamespace;
  NILEO_CENTRES: string;
  ASSETS: Fetcher;
  IMAGES?: ImagesBinding;
  [key: `AEAT_${string}`]: Fetcher | undefined;
  [key: `SPFE_${string}`]: Fetcher | undefined;
  [key: `FISCAL_SIGNING_${string}`]: string | undefined;
  [key: `CENTRE_${string}`]: string | undefined;
}

export function centres(manifest: string): Centre[] {
  const values = z.array(centre).min(1).parse(JSON.parse(manifest));
  if (
    new Set(values.map((item) => item.id)).size !== values.length ||
    new Set(values.map((item) => item.origin)).size !== values.length
  )
    throw new Error("Repeated centre or origin");
  return values;
}

export function settings(env: Bindings, selected: Centre) {
  const raw = env[`CENTRE_${selected.id.toUpperCase()}`];
  if (!raw) throw new Error("Missing centre settings");
  return z.record(z.string().regex(/^[A-Z][A-Z_0-9]*$/), z.string()).parse(JSON.parse(raw));
}

export function appConfig(selected: Centre, values: Record<string, string>) {
  if (
    Object.keys(values).some((key) => key.endsWith("_FILE")) ||
    values.DATABASE_URL ||
    values.VALKEY_URL ||
    values.PAYMENT_HOOKS_ALLOW_PRIVATE === "true"
  )
    throw new Error("Unsupported platform setting");
  return loadConfig({
    ...values,
    NODE_ENV: "production",
    BETTER_AUTH_URL: selected.origin,
    NOTIFY_PUBLIC_URL: selected.origin,
    TRUSTED_ORIGINS: selected.origin,
    TRUST_PROXY: "true",
    MCP_RESOURCE_URL: selected.origin + "/mcp",
    PAYMENT_HOOKS_ALLOW_PRIVATE: "false",
    SYNC_REPLICA_GENERATION: selected.generation,
    NOTIFY_WORKER_ENABLED: "true",
    NOTIFY_EXTERNAL_WORKER_ENABLED: "false",
  });
}
