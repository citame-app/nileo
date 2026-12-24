import {
  type pushDeviceInputSchema,
  pushDeviceListSchema,
  pushDeviceSchema,
  pushPreferencesSchema,
  pushStatusSchema,
  type UpdatePushPreferences,
} from "@sob/contracts";
import { z } from "zod";
import type { ApiClient } from "./client";

/** Push notifications of the Nileo app (ADR 0033): this user's devices and what reaches them. */
export function pushEndpoints(client: ApiClient) {
  return {
    /** Which providers the server delivers through; both false when push is off. */
    status: () => client.get("/me/push-status", pushStatusSchema, { cache: "no-store" }),
    devices: () => client.get("/me/push-devices", pushDeviceListSchema, { cache: "no-store" }),
    /** Registers (or refreshes) the device `id`, an id the app keeps for this install. */
    register: (id: string, input: z.input<typeof pushDeviceInputSchema>) =>
      client.put(`/me/push-devices/${encodeURIComponent(id)}`, input, pushDeviceSchema),
    unregister: (id: string) =>
      client.delete(`/me/push-devices/${encodeURIComponent(id)}`, z.null()),
    preferences: () =>
      client.get("/me/push-preferences", pushPreferencesSchema, { cache: "no-store" }),
    savePreferences: (input: UpdatePushPreferences) =>
      client.put("/me/push-preferences", input, pushPreferencesSchema),
  };
}
