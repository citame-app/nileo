import { readFileSync } from "node:fs";
import { initialSyncGeneration, syncGenerationSchema } from "@sob/contracts";
import { z } from "zod";
import { type PushConfig, parsePushConfig } from "./modules/push/config";
import type { AddonConfig } from "./payments/addon";
import { paymentEncryptionKey } from "./payments/mandate-vault";
import type { RedsysConfig } from "./payments/redsys";
import { buildGateway, type PaymentProvidersConfig } from "./payments/registry";
import type { StripeConfig } from "./payments/stripe";

function updateConfig(raw?: string, token?: string) {
  if (!raw && !token) return;
  const url = raw && URL.parse(raw);
  if (
    !url ||
    !token ||
    !/^[!-~]{32,}$/.test(token) ||
    (url.protocol !== "https:" &&
      !["http://updater:8788", "http://127.0.0.1:8788"].includes(url.origin)) ||
    ![url.origin, url.origin + "/", url.origin + "/updates"].includes(raw)
  )
    throw new Error("Invalid NILEO_UPDATE_URL or NILEO_UPDATE_TOKEN");
  return { endpoint: url.origin + "/updates", token };
}

const positiveInt = z.coerce.number().int().positive();

const envSchema = z.object({
  DATABASE_URL: z.string().min(1).default("postgres://sob:sob@localhost:5432/sob"),
  VALKEY_URL: z.string().min(1).default("redis://localhost:6379"),
  /** Prefix for every Valkey key, so several environments (or test runs) can share a server. */
  VALKEY_KEY_PREFIX: z.string().default("sob:"),
  PORT: positiveInt.default(3000),
  WORKER_HEALTH_PORT: positiveInt.max(65535).optional(),
  /**
   * Seconds a connection may idle before the listener closes it (Bun's own default is 10, below the
   * 15 s SSE heartbeat; `/sync/stream` is exempt either way). 0 disables, 255 is Bun's maximum.
   */
  HTTP_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().min(0).max(255).default(30),
  /** Largest request body in bytes; bigger ones are answered 413. Default 1 MiB. */
  HTTP_MAX_BODY_BYTES: positiveInt.default(1_048_576),
  NODE_ENV: z.string().optional(),
  NILEO_UPDATE_URL: z.string().optional(),
  NILEO_UPDATE_TOKEN: z.string().optional(),

  /** Better Auth signing/encryption secret. 32+ characters; generate with `openssl rand -base64 32`. */
  BETTER_AUTH_SECRET: z
    .string({ error: "BETTER_AUTH_SECRET is required" })
    .min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  /** Public base URL of the API (used for cookies, callbacks and origin checks). */
  BETTER_AUTH_URL: z.url().default("http://localhost:3000"),
  /**
   * Clients must confirm their email address before they can sign in (and so before they can
   * book). On by default; turning it off is for local development without a mail server.
   */
  AUTH_REQUIRE_EMAIL_VERIFICATION: z.stringbool().default(true),
  NILEO_DISABLE_PUBLIC_SIGNUP: z.stringbool().default(false),
  /** Comma-separated origins allowed to call the auth endpoints from a browser (the web app). */
  TRUSTED_ORIGINS: z.string().default(""),
  /** Only the cookie-free booking API, independent of trusted session origins. */
  NILEO_BOOKING_ORIGINS: z.string().default(""),

  /**
   * Bearer token Prometheus presents to `/metrics`. Unset: `/metrics` answers only requests that
   * did not come through the public proxy (internal network scrape). Min 16 characters.
   */
  METRICS_TOKEN: z.union([z.string().min(16), z.literal("").transform(() => undefined)]).optional(),

  /**
   * On SIGTERM `/ready` answers 503 for this long before the listener closes, so the load
   * balancer drains the instance first. Keep it below the orchestrator's kill timeout.
   */
  SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).default(0),

  /** Trust `X-Forwarded-For` for the client IP. Enable only behind a reverse proxy you control. */
  TRUST_PROXY: z.stringbool().default(false),
  RATE_LIMIT_GLOBAL_MAX: positiveInt.default(300),
  RATE_LIMIT_GLOBAL_WINDOW_SECONDS: positiveInt.default(60),
  RATE_LIMIT_AUTH_MAX: positiveInt.default(10),
  RATE_LIMIT_AUTH_WINDOW_SECONDS: positiveInt.default(60),
  // Allow several accounts to hydrate from one office network, with a separate per-account cap.
  SYNC_PULL_RATE_LIMIT_NETWORK_MAX: positiveInt.default(1200),
  SYNC_PULL_RATE_LIMIT_ACCOUNT_MAX: positiveInt.default(150),
  SYNC_PULL_RATE_LIMIT_WINDOW_SECONDS: positiveInt.default(60),
  /** New SSE connections per caller and window: reconnect storms must not exhaust the server. */
  SYNC_STREAM_RATE_LIMIT_MAX: positiveInt.default(30),
  SYNC_STREAM_RATE_LIMIT_WINDOW_SECONDS: positiveInt.default(60),
  /** Every API replica must change this together when activating restored data. */
  SYNC_REPLICA_GENERATION: syncGenerationSchema.default(initialSyncGeneration),

  /**
   * Public URL of the MCP endpoint, which is also the OAuth resource (RFC 8707) and the token
   * audience. Defaults to `<BETTER_AUTH_URL>/mcp`: the web app's origin, forwarded to the API.
   */
  MCP_RESOURCE_URL: z.union([z.url(), z.literal("").transform(() => undefined)]).optional(),
  MCP_ALLOWED_ORIGINS: z.string().default(""),
  /** Lifetime of OAuth access tokens. Short on purpose to limit exposure of a stolen bearer. */
  OAUTH_ACCESS_TOKEN_TTL_SECONDS: positiveInt.default(900),
  /** Lifetime of OAuth refresh tokens (rotated on every use). */
  OAUTH_REFRESH_TOKEN_TTL_SECONDS: positiveInt.default(14 * 24 * 60 * 60),
  /** Token, authorize, consent, revoke and introspection calls per caller and window. */
  RATE_LIMIT_OAUTH_MAX: positiveInt.default(60),
  RATE_LIMIT_OAUTH_WINDOW_SECONDS: positiveInt.default(60),
  /** Anonymous dynamic client registrations per caller and window. */
  RATE_LIMIT_OAUTH_REGISTER_MAX: positiveInt.default(10),
  RATE_LIMIT_OAUTH_REGISTER_WINDOW_SECONDS: positiveInt.default(60),
  /** MCP requests per caller and window. */
  RATE_LIMIT_MCP_MAX: positiveInt.default(120),
  RATE_LIMIT_MCP_WINDOW_SECONDS: positiveInt.default(60),

  /** Provider for new online payments. Others with full credentials keep refunding their own. */
  PAYMENT_PROVIDER: z.enum(["none", "redsys", "stripe", "addon"]).default("none"),
  REDSYS_MERCHANT_CODE: z.string().optional(),
  REDSYS_TERMINAL: z.string().optional(),
  REDSYS_SECRET_KEY: z.string().optional(),
  REDSYS_ENVIRONMENT: z.enum(["test", "live"]).default("test"),
  REDSYS_BIZUM_ENABLED: z.stringbool().default(false),
  REDSYS_RECURRING_ENABLED: z.stringbool().default(false),
  PAYMENT_TOKEN_ENCRYPTION_KEY: z.string().optional(),
  STRIPE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_LINK_ENABLED: z.stringbool().default(false),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  ADDON_MERCHANT_ID: z.string().optional(),
  ADDON_ACCOUNT: z.string().default("internet"),
  ADDON_SHARED_SECRET: z.string().optional(),
  ADDON_REBATE_PASSWORD: z.string().optional(),
  ADDON_ENVIRONMENT: z.enum(["test", "live"]).default("test"),

  /** Lets payment hooks and terminals use http and addresses of the salon's own network. */
  PAYMENT_HOOKS_ALLOW_PRIVATE: z.stringbool().default(false),

  /** Runs the notification worker inside the API process (see also `bun run worker`). */
  NOTIFY_WORKER_ENABLED: z.stringbool().default(false),
  NOTIFY_EXTERNAL_WORKER_ENABLED: z.stringbool().default(false),
  META_WHATSAPP_APP_ID: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .regex(/^\d{5,32}$/)
      .optional(),
  ),
  META_WHATSAPP_CONFIG_ID: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .regex(/^\d{5,32}$/)
      .optional(),
  ),
  META_WHATSAPP_APP_SECRET: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().min(16).optional(),
  ),
  META_WHATSAPP_VERIFY_TOKEN: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().min(24).optional(),
  ),
  META_WHATSAPP_GRAPH_VERSION: z
    .string()
    .regex(/^v\d{2}\.0$/)
    .default("v27.0"),

  NOTIFY_EMAIL_PROVIDER: z.enum(["none", "smtp", "resend"]).default("none"),
  /** `smtp://user:pass@host:587` or `smtps://...`. Never logged. */
  SMTP_URL: z.string().optional(),
  RESEND_API_KEY: z.string().trim().optional(),
  NOTIFY_EMAIL_FROM: z.string().min(3).default("Nileo <no-reply@localhost>"),
  /** `twilio` uses the Twilio REST adapter; `none` (default) skips every SMS. */
  NOTIFY_SMS_PROVIDER: z.enum(["none", "twilio"]).default("none"),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  /** Sender number or messaging service id, E.164 or `MG...`. */
  TWILIO_FROM: z.string().optional(),
  NOTIFY_CAMPAIGN_TEST_SMS_TO: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .regex(/^\+[1-9]\d{7,14}$/)
      .optional(),
  ),
  NOTIFY_POLL_INTERVAL_MS: positiveInt.default(5000),
  NOTIFY_BATCH_SIZE: positiveInt.default(10),
  /** How long a claimed job stays invisible to other workers before it is retried. */
  NOTIFY_VISIBILITY_TIMEOUT_SECONDS: positiveInt.default(120),
  NOTIFY_MAX_ATTEMPTS: positiveInt.default(5),
  NOTIFY_BACKOFF_BASE_SECONDS: positiveInt.default(30),
  NOTIFY_BACKOFF_MAX_SECONDS: positiveInt.default(3600),
  /** Scheduled housekeeping (see docs/operations.md). Runs in the worker, and in the API when it hosts the worker. */
  MAINTENANCE_ENABLED: z.stringbool().default(true),
  MAINTENANCE_INTERVAL_HOURS: positiveInt.default(24),
  SYNC_LOG_RETENTION_DAYS: positiveInt.default(30),
  REMINDER_RETENTION_DAYS: positiveInt.default(90),
  DEAD_LETTER_RETENTION_DAYS: positiveInt.default(180),
  OAUTH_TOKEN_GRACE_DAYS: positiveInt.default(7),
  OAUTH_IDLE_CLIENT_DAYS: positiveInt.default(30),
  /** Language of messages for clients without a stored preference: `en` or `es-ES`. */
  NOTIFY_DEFAULT_LOCALE: z
    .enum(["en", "es-ES", "es-AR"])
    .default("es-ES")
    .transform((locale) => (locale === "es-AR" ? "es-ES" : locale)),
  /** Public origin of the web app used in links; defaults to BETTER_AUTH_URL. */
  NOTIFY_PUBLIC_URL: z.union([z.url(), z.literal("").transform(() => undefined)]).optional(),
});

export const apiSettingNames: ReadonlySet<string> = new Set(Object.keys(envSchema.shape));

export interface RateLimitRule {
  max: number;
  windowSeconds: number;
}

export interface WhatsAppConfig {
  appId: string;
  configId: string;
  appSecret: string;
  verifyToken: string;
  version: string;
}

export interface NotificationConfig {
  whatsapp?: WhatsAppConfig;
  workerEnabled: boolean;
  externalWorkerEnabled?: boolean;
  email: {
    provider: "none" | "smtp" | "resend";
    smtpAvailable?: boolean;
    smtpUrl?: string;
    resendApiKey?: string;
    from: string;
  };
  sms: { provider: "none" | "twilio"; accountSid?: string; authToken?: string; from?: string };
  campaignTestSmsTo?: string;
  pollIntervalMs: number;
  batchSize: number;
  visibilityTimeoutSeconds: number;
  maxAttempts: number;
  backoffBaseSeconds: number;
  backoffMaxSeconds: number;
  defaultLocale: "en" | "es-ES";
  /** Origin of the web app, no trailing slash. */
  publicUrl: string;
  /** HMAC key for opt-out links, derived from the auth secret. */
  signingSecret: string;
  /** Push providers of the Nileo app (FCM, APNs); absent or empty means push is off. */
  push?: PushConfig;
}

export interface MaintenanceConfig {
  enabled: boolean;
  intervalHours: number;
  retention: {
    syncLogDays: number;
    reminderDays: number;
    deadLetterDays: number;
    oauthGraceDays: number;
    idleClientDays: number;
  };
}

export interface AppConfig {
  syncReplicaGeneration: string;
  paymentHooksAllowPrivate: boolean;
  payments: PaymentProvidersConfig & {
    bizumEnabled: boolean;
    recurringEnabled: boolean;
    tokenEncryptionKey: string | null;
  };
  databaseUrl: string;
  valkeyUrl: string;
  valkeyKeyPrefix: string;
  bookingOrigins: string[];
  port: number;
  workerHealthPort?: number;
  http: { idleTimeoutSeconds: number; maxRequestBodyBytes: number };
  auth: {
    /** Optional isolated cookie namespace for private consultation servers on the same host. */
    cookiePrefix?: string;
    secret: string;
    baseURL: string;
    trustedOrigins: string[];
    /** Cookies carry the Secure attribute over https and in production. */
    secureCookies: boolean;
    requireEmailVerification: boolean;
    disablePublicSignup: boolean;
  };
  oauth: {
    /** Resource identifier and audience of every access token this API accepts at `/mcp`. */
    mcpResource: string;
    mcpAllowedOrigins: string[];
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
  };
  notifications: NotificationConfig;
  maintenance: MaintenanceConfig;
  trustProxy: boolean;
  metricsToken?: string;
  updates?: { endpoint: string; token: string };
  shutdownGraceMs: number;
  rateLimit: {
    global: RateLimitRule;
    auth: RateLimitRule;
    syncPullNetwork: RateLimitRule;
    syncPullAccount: RateLimitRule;
    syncStream: RateLimitRule;
    oauth: RateLimitRule;
    oauthRegister: RateLimitRule;
    mcp: RateLimitRule;
  };
}

/** Variables that may be supplied as `<NAME>_FILE=/run/secrets/...` (Docker and Kubernetes secrets). */
const FILE_BACKED = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "SMTP_URL",
  "RESEND_API_KEY",
  "TWILIO_AUTH_TOKEN",
  "METRICS_TOKEN",
  "REDSYS_SECRET_KEY",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "ADDON_SHARED_SECRET",
  "ADDON_REBATE_PASSWORD",
  "META_WHATSAPP_APP_SECRET",
  "META_WHATSAPP_VERIFY_TOKEN",
  "FCM_SERVICE_ACCOUNT",
  "APNS_KEY",
] as const;

function readSecretFile(name: string, path: string) {
  try {
    return readFileSync(path, "utf8").replace(/\r?\n+$/, "");
  } catch {
    throw new Error(`Invalid environment configuration:\n  - ${name}_FILE: cannot read ${path}`);
  }
}

/** A plain variable wins; otherwise the file's content (minus the trailing newline) is used. */
function withSecretFiles(env: Record<string, string | undefined>) {
  const resolved = { ...env };
  for (const name of FILE_BACKED) {
    const path = env[`${name}_FILE`];
    if (env[name] || !path) continue;
    resolved[name] = readSecretFile(name, path);
  }
  return resolved;
}

export function bookingOrigins(raw: string, production: boolean) {
  const origins = new Set<string>();
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    if (!value) continue;
    const url = URL.parse(value);
    const local = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      !url ||
      !/^https?:\/\/[^\s\\/?#@*%]+\/?$/i.test(value) ||
      (url.protocol !== "https:" && (production || !local))
    ) {
      throw new Error(
        "Invalid environment configuration:\n  - NILEO_BOOKING_ORIGINS: list exact HTTPS origins without paths, wildcards or credentials (HTTP loopback only in development)",
      );
    }
    origins.add(url.origin);
  }
  return [...origins];
}

/** Parses and validates the environment once, failing fast with every problem listed. */
export function loadConfig(input: Record<string, string | undefined> = process.env): AppConfig {
  const env = withSecretFiles(input);
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(env)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  const e = parsed.data;
  const mcpResource = e.MCP_RESOURCE_URL ?? `${e.BETTER_AUTH_URL.replace(/\/+$/, "")}/mcp`;
  for (const [name, value] of [
    ["BETTER_AUTH_URL", e.BETTER_AUTH_URL],
    ["MCP_RESOURCE_URL", mcpResource],
  ] as const) {
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      value.includes("?") ||
      value.includes("#") ||
      (e.NODE_ENV === "production" && url.protocol !== "https:" && !loopback)
    ) {
      throw new Error(
        `Invalid environment configuration:\n  - ${name}: use a public HTTPS URL without credentials, query or fragment (HTTP is available on loopback)`,
      );
    }
  }
  const metaFields = [
    e.META_WHATSAPP_APP_ID,
    e.META_WHATSAPP_CONFIG_ID,
    e.META_WHATSAPP_APP_SECRET,
    e.META_WHATSAPP_VERIFY_TOKEN,
  ];
  if (metaFields.some(Boolean) && !metaFields.every(Boolean)) {
    throw new Error(
      "Set all four META_WHATSAPP_APP_ID, META_WHATSAPP_CONFIG_ID, META_WHATSAPP_APP_SECRET and META_WHATSAPP_VERIFY_TOKEN or leave all unset",
    );
  }
  if (e.NOTIFY_EMAIL_PROVIDER === "resend" && !e.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is required when NOTIFY_EMAIL_PROVIDER=resend");
  }
  if (e.NOTIFY_EMAIL_PROVIDER === "smtp" && !e.SMTP_URL) {
    throw new Error(
      "Invalid environment configuration:\n  - SMTP_URL: required when NOTIFY_EMAIL_PROVIDER=smtp",
    );
  }
  if (
    e.NODE_ENV === "production" &&
    e.AUTH_REQUIRE_EMAIL_VERIFICATION &&
    e.NOTIFY_EMAIL_PROVIDER === "none"
  ) {
    throw new Error(
      "Invalid environment configuration:\n  - AUTH_REQUIRE_EMAIL_VERIFICATION: clients could never confirm their address. " +
        "Configure smtp (SMTP_URL) or resend (RESEND_API_KEY), or set AUTH_REQUIRE_EMAIL_VERIFICATION=false to opt out explicitly",
    );
  }
  if (
    e.NOTIFY_SMS_PROVIDER === "twilio" &&
    !(e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_FROM)
  ) {
    throw new Error(
      "Invalid environment configuration:\n  - TWILIO_*: ACCOUNT_SID, AUTH_TOKEN and FROM are required when NOTIFY_SMS_PROVIDER=twilio",
    );
  }
  let tokenEncryptionKey: string | null = null;
  if (e.REDSYS_RECURRING_ENABLED) {
    if (e.PAYMENT_PROVIDER !== "redsys") throw new Error("Recurring payments requires Redsys");
    const keyFile = input.PAYMENT_TOKEN_ENCRYPTION_KEY_FILE;
    const key =
      e.PAYMENT_TOKEN_ENCRYPTION_KEY ||
      (keyFile ? readSecretFile("PAYMENT_TOKEN_ENCRYPTION_KEY", keyFile) : undefined);
    if (!key) throw new Error("PAYMENT_TOKEN_ENCRYPTION_KEY is required for recurring payments");
    paymentEncryptionKey(key);
    tokenEncryptionKey = key;
  }
  const publicURL = e.NOTIFY_PUBLIC_URL || e.BETTER_AUTH_URL;
  const required = (provider: string, names: [string, string | undefined][]) => {
    const missing = names.filter(([, value]) => !value).map(([name]) => name);
    if (e.PAYMENT_PROVIDER === provider && missing.length > 0)
      throw new Error(`${missing.join(", ")} required when PAYMENT_PROVIDER=${provider}`);
    return missing.length === 0;
  };
  // Each provider is built when its credentials are complete, so switching the active one
  // still lets earlier payments be refunded and late notifications be settled.
  const redsys: RedsysConfig | null = required("redsys", [
    ["REDSYS_MERCHANT_CODE", e.REDSYS_MERCHANT_CODE],
    ["REDSYS_TERMINAL", e.REDSYS_TERMINAL],
    ["REDSYS_SECRET_KEY", e.REDSYS_SECRET_KEY],
  ])
    ? {
        merchantCode: e.REDSYS_MERCHANT_CODE ?? "",
        terminal: e.REDSYS_TERMINAL ?? "",
        secret: e.REDSYS_SECRET_KEY ?? "",
        environment: e.REDSYS_ENVIRONMENT,
        publicURL,
        recurringEnabled: e.REDSYS_RECURRING_ENABLED && e.PAYMENT_PROVIDER === "redsys",
        bizumEnabled: e.REDSYS_BIZUM_ENABLED,
      }
    : null;
  const stripe: StripeConfig | null = required("stripe", [
    ["STRIPE_SECRET_KEY", e.STRIPE_SECRET_KEY],
    ["STRIPE_WEBHOOK_SECRET", e.STRIPE_WEBHOOK_SECRET],
  ])
    ? {
        publishableKey: e.STRIPE_PUBLISHABLE_KEY,
        linkEnabled: e.STRIPE_LINK_ENABLED,
        secretKey: e.STRIPE_SECRET_KEY ?? "",
        webhookSecret: e.STRIPE_WEBHOOK_SECRET ?? "",
        publicURL,
      }
    : null;
  const addon: AddonConfig | null = required("addon", [
    ["ADDON_MERCHANT_ID", e.ADDON_MERCHANT_ID],
    ["ADDON_SHARED_SECRET", e.ADDON_SHARED_SECRET],
  ])
    ? {
        merchantId: e.ADDON_MERCHANT_ID ?? "",
        account: e.ADDON_ACCOUNT,
        sharedSecret: e.ADDON_SHARED_SECRET ?? "",
        rebatePassword: e.ADDON_REBATE_PASSWORD || null,
        environment: e.ADDON_ENVIRONMENT,
        publicURL,
      }
    : null;
  const providers = { provider: e.PAYMENT_PROVIDER, redsys, stripe, addon };
  // Validate every configured provider before accepting traffic; never performs a request.
  for (const provider of ["redsys", "stripe", "addon"] as const) buildGateway(provider, providers);
  return {
    syncReplicaGeneration: e.SYNC_REPLICA_GENERATION,
    paymentHooksAllowPrivate: e.PAYMENT_HOOKS_ALLOW_PRIVATE,
    payments: {
      ...providers,
      bizumEnabled: e.REDSYS_BIZUM_ENABLED && e.PAYMENT_PROVIDER === "redsys",
      recurringEnabled: e.REDSYS_RECURRING_ENABLED,
      tokenEncryptionKey,
    },
    databaseUrl: e.DATABASE_URL,
    valkeyUrl: e.VALKEY_URL,
    valkeyKeyPrefix: e.VALKEY_KEY_PREFIX,
    bookingOrigins: bookingOrigins(e.NILEO_BOOKING_ORIGINS, e.NODE_ENV === "production"),
    port: e.PORT,
    workerHealthPort: e.WORKER_HEALTH_PORT,
    http: {
      idleTimeoutSeconds: e.HTTP_IDLE_TIMEOUT_SECONDS,
      maxRequestBodyBytes: e.HTTP_MAX_BODY_BYTES,
    },
    auth: {
      secret: e.BETTER_AUTH_SECRET,
      baseURL: e.BETTER_AUTH_URL,
      trustedOrigins: e.TRUSTED_ORIGINS.split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
      secureCookies: e.NODE_ENV === "production" || e.BETTER_AUTH_URL.startsWith("https://"),
      requireEmailVerification: e.AUTH_REQUIRE_EMAIL_VERIFICATION,
      disablePublicSignup: e.NILEO_DISABLE_PUBLIC_SIGNUP,
    },
    oauth: {
      mcpResource,
      mcpAllowedOrigins: e.MCP_ALLOWED_ORIGINS.split(",")
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean),
      accessTokenTtlSeconds: e.OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlSeconds: e.OAUTH_REFRESH_TOKEN_TTL_SECONDS,
    },
    notifications: {
      whatsapp:
        e.META_WHATSAPP_APP_ID &&
        e.META_WHATSAPP_CONFIG_ID &&
        e.META_WHATSAPP_APP_SECRET &&
        e.META_WHATSAPP_VERIFY_TOKEN
          ? {
              appId: e.META_WHATSAPP_APP_ID,
              configId: e.META_WHATSAPP_CONFIG_ID,
              appSecret: e.META_WHATSAPP_APP_SECRET,
              verifyToken: e.META_WHATSAPP_VERIFY_TOKEN,
              version: e.META_WHATSAPP_GRAPH_VERSION,
            }
          : undefined,
      workerEnabled: e.NOTIFY_WORKER_ENABLED,
      externalWorkerEnabled: e.NOTIFY_EXTERNAL_WORKER_ENABLED,
      email: {
        provider: e.NOTIFY_EMAIL_PROVIDER,
        smtpUrl: e.SMTP_URL,
        resendApiKey: e.RESEND_API_KEY,
        from: e.NOTIFY_EMAIL_FROM,
      },
      sms: {
        provider: e.NOTIFY_SMS_PROVIDER,
        accountSid: e.TWILIO_ACCOUNT_SID,
        authToken: e.TWILIO_AUTH_TOKEN,
        from: e.TWILIO_FROM,
      },
      campaignTestSmsTo: e.NOTIFY_CAMPAIGN_TEST_SMS_TO,
      pollIntervalMs: e.NOTIFY_POLL_INTERVAL_MS,
      batchSize: e.NOTIFY_BATCH_SIZE,
      visibilityTimeoutSeconds: e.NOTIFY_VISIBILITY_TIMEOUT_SECONDS,
      maxAttempts: e.NOTIFY_MAX_ATTEMPTS,
      backoffBaseSeconds: e.NOTIFY_BACKOFF_BASE_SECONDS,
      backoffMaxSeconds: e.NOTIFY_BACKOFF_MAX_SECONDS,
      defaultLocale: e.NOTIFY_DEFAULT_LOCALE,
      publicUrl: (e.NOTIFY_PUBLIC_URL ?? e.BETTER_AUTH_URL).replace(/\/+$/, ""),
      signingSecret: `sob.notifications.v1:${e.BETTER_AUTH_SECRET}`,
      push: parsePushConfig(env),
    },
    maintenance: {
      enabled: e.MAINTENANCE_ENABLED,
      intervalHours: e.MAINTENANCE_INTERVAL_HOURS,
      retention: {
        syncLogDays: e.SYNC_LOG_RETENTION_DAYS,
        reminderDays: e.REMINDER_RETENTION_DAYS,
        deadLetterDays: e.DEAD_LETTER_RETENTION_DAYS,
        oauthGraceDays: e.OAUTH_TOKEN_GRACE_DAYS,
        idleClientDays: e.OAUTH_IDLE_CLIENT_DAYS,
      },
    },
    trustProxy: e.TRUST_PROXY,
    metricsToken: e.METRICS_TOKEN,
    updates: updateConfig(e.NILEO_UPDATE_URL, e.NILEO_UPDATE_TOKEN),
    shutdownGraceMs: e.SHUTDOWN_GRACE_MS,
    rateLimit: {
      global: { max: e.RATE_LIMIT_GLOBAL_MAX, windowSeconds: e.RATE_LIMIT_GLOBAL_WINDOW_SECONDS },
      auth: { max: e.RATE_LIMIT_AUTH_MAX, windowSeconds: e.RATE_LIMIT_AUTH_WINDOW_SECONDS },
      syncPullNetwork: {
        max: e.SYNC_PULL_RATE_LIMIT_NETWORK_MAX,
        windowSeconds: e.SYNC_PULL_RATE_LIMIT_WINDOW_SECONDS,
      },
      syncPullAccount: {
        max: e.SYNC_PULL_RATE_LIMIT_ACCOUNT_MAX,
        windowSeconds: e.SYNC_PULL_RATE_LIMIT_WINDOW_SECONDS,
      },
      syncStream: {
        max: e.SYNC_STREAM_RATE_LIMIT_MAX,
        windowSeconds: e.SYNC_STREAM_RATE_LIMIT_WINDOW_SECONDS,
      },
      oauth: { max: e.RATE_LIMIT_OAUTH_MAX, windowSeconds: e.RATE_LIMIT_OAUTH_WINDOW_SECONDS },
      oauthRegister: {
        max: e.RATE_LIMIT_OAUTH_REGISTER_MAX,
        windowSeconds: e.RATE_LIMIT_OAUTH_REGISTER_WINDOW_SECONDS,
      },
      mcp: { max: e.RATE_LIMIT_MCP_MAX, windowSeconds: e.RATE_LIMIT_MCP_WINDOW_SECONDS },
    },
  };
}
