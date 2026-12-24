import type {
  PaymentGatewayCredentials,
  PaymentGatewaySettings,
  PaymentGatewayUpdate,
  PaymentGatewayCheck,
} from "@sob/contracts";
import type { AppDeps } from "../app";
import { DomainError } from "../errors";
import { buildGateway, type PaymentProvidersConfig } from "./registry";
import {
  readPaymentSettings,
  writePaymentSettings,
  PaymentSettingsConflictError,
  PaymentSettingsUnavailableError,
  type StoredPaymentSettings,
} from "./settings-store";
import { STRIPE_API_VERSION } from "./stripe";

type Dependencies = Pick<AppDeps, "db" | "config">;
function resolve(
  { config }: Dependencies,
  settings: StoredPaymentSettings | null,
): PaymentProvidersConfig {
  const providers: PaymentProvidersConfig = {
    ...config.payments,
    provider: settings?.active ?? config.payments.provider,
  };
  const publicURL = config.notifications.publicUrl;
  for (const entry of Object.values(settings?.credentials ?? {})) {
    switch (entry.provider) {
      case "stripe":
        providers.stripe = { ...entry, publicURL };
        break;
      case "redsys":
        providers.redsys = { ...entry, publicURL, recurringEnabled: false };
        break;
      case "addon":
        providers.addon = { ...entry, publicURL, rebatePassword: entry.rebatePassword ?? null };
        break;
    }
  }
  return providers;
}
async function load(deps: Dependencies) {
  try {
    return await readPaymentSettings(deps.db, deps.config.auth.secret);
  } catch (error) {
    if (error instanceof PaymentSettingsUnavailableError)
      throw new DomainError("payment_unavailable", "Payment settings unavailable");
    throw error;
  }
}
export async function effectivePaymentProviders(deps: Dependencies) {
  return resolve(deps, (await load(deps)).settings);
}
function describeSettings(
  deps: Dependencies,
  revision: number,
  settings: StoredPaymentSettings | null,
): PaymentGatewaySettings {
  const config = resolve(deps, settings);
  const origin = new URL(deps.config.notifications.publicUrl).origin;
  return {
    revision,
    active: config.provider,
    providers: (["stripe", "redsys", "addon"] as const).map((provider) => ({
      provider,
      source: settings?.credentials[provider]
        ? "dashboard"
        : config[provider]
          ? "environment"
          : "none",
      environment: buildGateway(provider, config)?.environment ?? null,
      notificationUrl: `${origin}/api/payments/${provider}/notify`,
    })),
  };
}
export async function getPaymentGateways(deps: Dependencies) {
  const { revision, settings } = await load(deps);
  return describeSettings(deps, revision, settings);
}
function validatedGateway(config: PaymentProvidersConfig) {
  try {
    const gateway = config.provider === "none" ? null : buildGateway(config.provider, config);
    if (gateway) return gateway;
  } catch {
    // Never include provider exceptions or user input in validation responses.
  }
  throw new DomainError("validation_error", "Invalid payment gateway configuration");
}
export async function checkPaymentGateway(
  deps: Dependencies,
  entry: PaymentGatewayCredentials,
  transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<PaymentGatewayCheck> {
  const provider = entry.provider;
  const gateway = validatedGateway(
    resolve(deps, { active: provider, credentials: { [provider]: entry } }),
  );
  if (entry.provider === "stripe") {
    try {
      const response = await transport("https://api.stripe.com/v1/checkout/sessions?limit=1", {
        headers: {
          Authorization: "Bearer " + entry.secretKey,
          "Stripe-Version": STRIPE_API_VERSION,
        },
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error();
    } catch {
      throw new DomainError("payment_unavailable", "Could not verify Stripe Checkout access");
    }
  }
  return {
    provider,
    environment: gateway.environment,
    verification: provider === "stripe" ? "remote" : "local",
  };
}
export async function savePaymentGateways(
  deps: Dependencies,
  input: PaymentGatewayUpdate,
  actorId: string,
) {
  const { revision, settings } = await load(deps);
  const conflict = new DomainError("version_conflict", "Payment settings changed");
  if (input.revision !== revision) throw conflict;
  const credentials = { ...settings?.credentials };
  if (input.credentials) {
    if (input.credentials.provider === "redsys" && deps.config.payments.recurringEnabled)
      throw new DomainError(
        "validation_error",
        "Recurring Redsys credentials are managed by the server",
      );
    credentials[input.credentials.provider] = input.credentials;
  }
  const next = { active: input.active, credentials };
  if (input.active !== "none") {
    const gateway = validatedGateway(resolve(deps, next));
    if (gateway.environment === "live" && !input.confirmLive)
      throw new DomainError("validation_error", "Confirm live payments");
    if (input.credentials?.provider === "stripe")
      await checkPaymentGateway(deps, input.credentials);
  }
  try {
    const updated = await writePaymentSettings(
      deps.db,
      deps.config.auth.secret,
      revision,
      next,
      actorId,
    );
    return describeSettings(deps, updated, next);
  } catch (error) {
    if (error instanceof PaymentSettingsConflictError) throw conflict;
    throw error;
  }
}
