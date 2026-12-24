import { AsyncLocalStorage } from "node:async_hooks";

export interface FiscalPlatform {
  variables: Readonly<Record<string, string | undefined>>;
  signingPem?: string;
  declaration?: () => Promise<Buffer>;
  aeat?: (url: string, init: RequestInit) => Promise<Response>;
  spfe?: (url: string, init: RequestInit) => Promise<Response>;
}

// Requests and alarms can overlap in one isolate. Never copy tenant secrets into process.env.
export const fiscalPlatform = new AsyncLocalStorage<FiscalPlatform>();

export function fiscalEnvironment() {
  return fiscalPlatform.getStore()?.variables ?? process.env;
}

export function externalCertificate() {
  return (
    !!fiscalPlatform.getStore() || !!(process.env.NILEO_AEAT_CERT || process.env.NILEO_SPFE_CERT)
  );
}
