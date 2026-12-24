import { z } from "zod";
import {
  checkoutInvoicesSchema,
  type FiscalRecipient,
  fiscalInvoicePageSchema,
  fiscalSettingsSchema,
  type UpdateFiscalSettings,
} from "@sob/contracts";
import type { ApiClient } from "./client";

export const fiscalSettingsKey = ["admin", "fiscal", "settings"] as const;
export const fiscalInvoicesKey = (page: number) => ["admin", "fiscal", "invoices", page] as const;
export const checkoutInvoicesKey = (mode: "admin" | "client", checkoutId: string) =>
  ["fiscal", mode, "checkout", checkoutId] as const;

export function fiscalEndpoints(client: ApiClient) {
  return {
    settings: (signal?: AbortSignal) =>
      client.get("/admin/fiscal/settings", fiscalSettingsSchema, { signal }),
    importCertificate: (bundle: string, password: string, expected: string | null) =>
      client.post(
        "/admin/fiscal/certificate",
        { bundle, password, expected },
        z.object({ fingerprint: z.string(), expires: z.string() }),
      ),
    saveSettings: (input: UpdateFiscalSettings) =>
      client.put("/admin/fiscal/settings", input, fiscalSettingsSchema),
    invoices: (page: number, signal?: AbortSignal) =>
      client.get(`/admin/fiscal/invoices?page=${page}`, fiscalInvoicePageSchema, { signal }),
    checkout: (mode: "admin" | "client", checkoutId: string, signal?: AbortSignal) =>
      client.get(
        `/${mode === "admin" ? "admin" : "me"}/fiscal/checkouts/${checkoutId}`,
        checkoutInvoicesSchema,
        { signal },
      ),
    issueFull: (checkoutId: string, recipient: FiscalRecipient) =>
      client.post(`/admin/fiscal/checkouts/${checkoutId}/full`, recipient, checkoutInvoicesSchema),
  };
}
