import { type AddonConfig, AddonGateway } from "./addon";
import { type RedsysConfig, RedsysGateway } from "./redsys";
import { type StripeConfig, StripeGateway } from "./stripe";
import type { PaymentGateway, PaymentProviderId } from "./types";

export interface PaymentProvidersConfig {
  /** Provider that takes new online payments. */
  provider: "none" | PaymentProviderId;
  /**
   * Every provider with complete credentials. Non-active ones keep receiving late
   * notifications and refunding the payments they captured before a switch.
   */
  redsys: RedsysConfig | null;
  stripe: StripeConfig | null;
  addon: AddonConfig | null;
}

export interface PaymentGateways {
  /** Gateway for new payments, or null when online payments are off. */
  active: PaymentGateway | null;
  get(provider: string | null | undefined): PaymentGateway | null;
}

export function buildGateway(
  provider: PaymentProviderId,
  config: PaymentProvidersConfig,
): PaymentGateway | null {
  switch (provider) {
    case "redsys":
      return config.redsys ? new RedsysGateway(config.redsys) : null;
    case "stripe":
      return config.stripe ? new StripeGateway(config.stripe) : null;
    case "addon":
      return config.addon ? new AddonGateway(config.addon) : null;
  }
}

/**
 * `override` replaces the active gateway (tests inject fakes this way); the other
 * configured providers stay available for the payments they hold.
 */
export function paymentGateways(
  config: PaymentProvidersConfig,
  override?: PaymentGateway | null,
): PaymentGateways {
  const cache = new Map<PaymentProviderId, PaymentGateway | null>();
  const get = (provider: string | null | undefined): PaymentGateway | null => {
    if (provider !== "redsys" && provider !== "stripe" && provider !== "addon") return null;
    if (override !== undefined && override?.provider === provider) return override;
    if (!cache.has(provider)) cache.set(provider, buildGateway(provider, config));
    return cache.get(provider) ?? null;
  };
  const active =
    override !== undefined ? override : config.provider === "none" ? null : get(config.provider);
  return { active, get };
}
