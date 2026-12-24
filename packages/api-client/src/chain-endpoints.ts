import {
  adminClientSchema,
  type ChainCentreInput,
  type ChainCentreUpdate,
  type ChainClientImport,
  type ChainClientLookup,
  type ChainPaymentInput,
  type ChainQuery,
  type ChainShipmentInput,
  chainCentreListSchema,
  chainCentreSchema,
  chainClientCentresSchema,
  chainClientSearchSchema,
  chainOverviewSchema,
  chainPaymentSchema,
  chainRedeemCentresSchema,
  chainSettlementSchema,
  chainShipmentListSchema,
  chainShipmentSchema,
  chainSignInSchema,
  publicChainSchema,
} from "@sob/contracts";
import { z } from "zod";
import type { ApiClient } from "./client";

export const chainKey = ["admin", "chain"] as const;
export const publicChainKey = ["salon", "chain"] as const;
export const chainShipmentsKey = ["admin", "chain-shipments"] as const;
export const chainClientCentresKey = ["admin", "chain-client-centres"] as const;
export const chainClientSearchKey = (lookup: ChainClientLookup) =>
  ["admin", "chain-client-search", lookup.phone ?? "", lookup.email ?? ""] as const;
export const chainRedeemCentresKey = ["admin", "chain-redeem-centres"] as const;
export const chainSettlementKey = (from: string, to: string) =>
  [...chainKey, "settlement", from, to] as const;
export const chainCentresKey = [...chainKey, "centres"] as const;
export const chainOverviewKey = (from: string, to: string) =>
  [...chainKey, "overview", from, to] as const;

export function chainEndpoints(client: ApiClient) {
  return {
    centres: (signal?: AbortSignal) =>
      client.get("/admin/chain/centres", chainCentreListSchema, { signal }),
    addCentre: (input: ChainCentreInput) =>
      client.post("/admin/chain/centres", input, chainCentreSchema),
    updateCentre: (id: string, input: ChainCentreUpdate) =>
      client.patch(`/admin/chain/centres/${id}`, input, chainCentreSchema),
    refreshCentres: () => client.post("/admin/chain/centres/refresh", {}, chainCentreListSchema),
    publicCentres: (signal?: AbortSignal) =>
      client.get("/salon/chain", publicChainSchema, { signal }),
    shipments: (signal?: AbortSignal) =>
      client.get("/admin/chain/shipments", chainShipmentListSchema, { signal }),
    sendShipment: (input: ChainShipmentInput) =>
      client.post("/admin/chain/shipments", input, chainShipmentSchema),
    cancelShipment: (id: string) =>
      client.post(`/admin/chain/shipments/${id}/cancel`, {}, chainShipmentSchema),
    clientCentres: (signal?: AbortSignal) =>
      client.get("/admin/chain/clients/centres", chainClientCentresSchema, { signal }),
    searchClients: (lookup: ChainClientLookup, signal?: AbortSignal) =>
      client.post("/admin/chain/clients/search", lookup, chainClientSearchSchema, { signal }),
    importClient: (input: ChainClientImport) =>
      client.post("/admin/chain/clients/import", input, adminClientSchema),
    redeemCentres: (signal?: AbortSignal) =>
      client.get("/admin/chain/redeem/centres", chainRedeemCentresSchema, { signal }),
    pay: (input: ChainPaymentInput) =>
      client.post("/admin/chain/payments", input, chainPaymentSchema),
    settlement: (range: ChainQuery, signal?: AbortSignal) =>
      client.get("/admin/chain/settlement", chainSettlementSchema, { query: range, signal }),
    signIn: (id: string) =>
      client.post(`/admin/chain/centres/${id}/sign-in`, {}, chainSignInSchema),
    removeCentre: (id: string) => client.delete(`/admin/chain/centres/${id}`, z.null()),
    overview: (range: { from: string; to: string }, signal?: AbortSignal) =>
      client.get("/admin/chain/overview", chainOverviewSchema, { query: range, signal }),
  };
}
