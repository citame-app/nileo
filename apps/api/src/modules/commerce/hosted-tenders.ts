import type { AppDeps } from "../../app";
import { type PaymentGateways, paymentGateways } from "../../payments/registry";
import { effectivePaymentProviders } from "../../payments/settings";
import type { PaymentGateway } from "../../payments/types";

/** Resolve once per request so a dashboard change reaches every running API instance. */
export async function gatewaysFor(deps: AppDeps): Promise<PaymentGateways> {
  return paymentGateways(await effectivePaymentProviders(deps), deps.paymentGateway);
}

export async function gatewayFor(deps: AppDeps) {
  return (await gatewaysFor(deps)).active;
}

export function bizumAvailable(gateway: PaymentGateway | null) {
  return Boolean(gateway?.supportsBizum);
}

export function checkoutBankTenders(_deps: AppDeps, gateway: PaymentGateway | null) {
  return gateway
    ? {
        bankTenders: {
          card: true,
          bizum: bizumAvailable(gateway),
          generation: _deps.config.syncReplicaGeneration,
        },
      }
    : {};
}
