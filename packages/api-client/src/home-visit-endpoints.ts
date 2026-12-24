import {
  homeVisitOfferSchema,
  homeVisitQuoteSchema,
  homeVisitZonesSchema,
  type UpsertHomeVisitZone,
} from "@sob/contracts";
import type { ApiClient } from "./client";

export const homeVisitZonesKey = ["admin", "home-visits", "zones"] as const;
export const homeVisitOfferKey = ["home-visits", "offer"] as const;
export const homeVisitQuoteKey = (postcode: string) => ["home-visits", "quote", postcode] as const;

export function homeVisitEndpoints(client: ApiClient) {
  return {
    offer: (signal?: AbortSignal) => client.get("/home-visits", homeVisitOfferSchema, { signal }),
    quote: (postcode: string, signal?: AbortSignal) =>
      client.get("/home-visits/quote", homeVisitQuoteSchema, { query: { postcode }, signal }),
    zones: (signal?: AbortSignal) =>
      client.get("/admin/home-visits/zones", homeVisitZonesSchema, { signal }),
    createZone: (input: UpsertHomeVisitZone) =>
      client.post("/admin/home-visits/zones", input, homeVisitZonesSchema),
    updateZone: (id: string, input: UpsertHomeVisitZone) =>
      client.put(`/admin/home-visits/zones/${id}`, input, homeVisitZonesSchema),
    deleteZone: (id: string) =>
      client.delete(`/admin/home-visits/zones/${id}`, homeVisitZonesSchema),
  };
}
