import { initialSalonSettingsSchema, syncGenerationSchema } from "@sob/contracts";
import { z } from "zod";
import { apiSettingNames, loadConfig } from "../../api/src/config";

export const maxBodyBytes = 16 * 1024 * 1024;

const localOnly = new Set([
  "DATABASE_URL",
  "VALKEY_URL",
  "VALKEY_KEY_PREFIX",
  "PORT",
  "WORKER_HEALTH_PORT",
  "HTTP_IDLE_TIMEOUT_SECONDS",
  "SHUTDOWN_GRACE_MS",
  "SMTP_URL",
]);
const extra = new Set([
  "NILEO_ADMIN_ONLY",
  "OWNER_EMAIL",
  "OWNER_PASSWORD",
  "OWNER_NAME",
  "SALON_NAME",
  "SALON_TIMEZONE",
  "BOOKING_WIDGET_ORIGINS",
  "TRANSFER_TOKEN",
  "FCM_SERVICE_ACCOUNT",
  "APNS_KEY",
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "APNS_BUNDLE_ID",
  "APNS_ENVIRONMENT",
  "NILEO_VERIFACTU",
  "NILEO_LOCAL_SIGNING",
  "NILEO_FISCAL_ISSUER",
  "NILEO_FISCAL_ISSUER_NAME",
  "NILEO_FISCAL_VERSION",
  "NILEO_INSTALLATION",
  "NILEO_VENDOR_NAME",
  "NILEO_VENDOR_NIF",
  "NILEO_SIMPLIFIED_LIMIT_EUR",
  "NILEO_DECLARATION_PDF",
  "NILEO_DECLARATION_SHA256",
  "NILEO_B2B_URL",
  "NILEO_B2B_INBOX",
  "NILEO_B2B_TOKEN",
  "NILEO_SPFE",
  "NILEO_SPFE_NIF",
  "NILEO_SPFE_CERT_TYPE",
]);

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
export interface CentreSecrets {
  NILEO_CENTRES: string;
  [key: `FISCAL_SIGNING_${string}`]: string | undefined;
  [key: `CENTRE_${string}`]: string | undefined;
}
export interface Bindings extends CentreSecrets {
  SALONS: DurableObjectNamespace;
  ASSETS: Fetcher;
  IMAGES?: ImagesBinding;
  [key: `AEAT_${string}`]: Fetcher | undefined;
  [key: `SPFE_${string}`]: Fetcher | undefined;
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

const variables = z.record(
  z.string().regex(/^[A-Z][A-Z_0-9]*$/),
  z.string().refine((value) => !value.includes("\0") && !/\p{Surrogate}/u.test(value)),
);

export function settings(env: CentreSecrets, selected: Centre) {
  const raw = env[`CENTRE_${selected.id.toUpperCase()}`];
  if (!raw) throw new Error("Missing centre settings");
  const values = variables.parse(JSON.parse(raw));
  const manifest = centres(env.NILEO_CENTRES);
  if (
    (values.NILEO_UPDATE_URL || values.NILEO_UPDATE_TOKEN) &&
    (manifest.length !== 1 || manifest[0]?.mode !== selected.mode || manifest[0].id !== selected.id)
  )
    throw new Error("Updates require a dedicated active centre");
  const privateKeys = [
    values.NILEO_UPDATE_TOKEN,
    values.BETTER_AUTH_SECRET,
    values.TRANSFER_TOKEN,
    values.METRICS_TOKEN,
  ].filter(Boolean);
  if (new Set(privateKeys).size !== privateKeys.length)
    throw new Error("Operator credentials must be distinct");
  for (const other of manifest) {
    if (other.id === selected.id) continue;
    const secret = env[`CENTRE_${other.id.toUpperCase()}`];
    if (!secret) continue;
    let peer;
    try {
      peer = JSON.parse(secret);
    } catch {
      // Broken JSON disables the affected salon only.
      continue;
    }
    if (
      privateKeys.includes(peer?.BETTER_AUTH_SECRET) ||
      privateKeys.includes(peer?.TRANSFER_TOKEN) ||
      privateKeys.includes(peer?.METRICS_TOKEN)
    )
      throw new Error("Each salon requires unique credentials");
  }
  if (selected.mode === "maintenance") {
    delete values.NILEO_UPDATE_TOKEN;
    delete values.NILEO_UPDATE_URL;
  }
  return values;
}

export function appConfig(selected: Centre, values: Record<string, string>) {
  for (const key of Object.keys(values)) {
    if (localOnly.has(key) || (!apiSettingNames.has(key) && !extra.has(key)))
      throw new Error("Unsupported platform setting");
  }
  if (
    (values.METRICS_TOKEN && /\s/.test(values.METRICS_TOKEN)) ||
    (values.PAYMENT_HOOKS_ALLOW_PRIVATE && values.PAYMENT_HOOKS_ALLOW_PRIVATE !== "false") ||
    (values.FCM_SERVICE_ACCOUNT && !values.FCM_SERVICE_ACCOUNT.trimStart().startsWith("{")) ||
    (values.APNS_KEY && !values.APNS_KEY.trimStart().startsWith("-----BEGIN")) ||
    (values.NILEO_SPFE !== undefined && !["off", "pre"].includes(values.NILEO_SPFE)) ||
    (values.NILEO_LOCAL_SIGNING !== undefined &&
      !["false", "true"].includes(values.NILEO_LOCAL_SIGNING)) ||
    (values.NILEO_SIMPLIFIED_LIMIT_EUR !== undefined &&
      !["400", "3000"].includes(values.NILEO_SIMPLIFIED_LIMIT_EUR)) ||
    (values.NILEO_ADMIN_ONLY !== undefined &&
      !["true", "false"].includes(values.NILEO_ADMIN_ONLY)) ||
    values.NOTIFY_EMAIL_PROVIDER === "smtp"
  )
    throw new Error("Unsupported platform setting");
  const config = loadConfig({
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
  if (config.http.maxRequestBodyBytes > maxBodyBytes) throw new Error("Request limit too large");
  config.notifications.email.smtpAvailable = false;
  const initialSalon = initialSalonSettingsSchema.parse({
    name: values.SALON_NAME ?? "Nileo",
    timezone: values.SALON_TIMEZONE ?? "Europe/Madrid",
  });
  return { ...config, initialSalon };
}
