import {
  type DeskSettings,
  deskPinRevealSchema,
  deskSettingsSchema,
  deskTeamSchema,
  deskUnlockedSchema,
} from "@sob/contracts";
import type { ApiClient } from "./client";

export const deskTeamKey = ["admin", "desk"] as const;
export const deskSettingsKey = ["desk-settings"] as const;

export function deskEndpoints(client: ApiClient) {
  return {
    team: (signal?: AbortSignal) => client.get("/admin/desk", deskTeamSchema, { signal }),
    save: (input: DeskSettings) => client.put("/admin/desk", input, deskTeamSchema),
    /** Without a PIN the server picks a new random one. */
    setPin: (staffId: string, pin?: string) =>
      client.put(`/admin/desk/pins/${staffId}`, pin ? { pin } : {}, deskTeamSchema),
    revealPin: (staffId: string) =>
      client.post(`/admin/desk/pins/${staffId}/reveal`, {}, deskPinRevealSchema),
    settings: (signal?: AbortSignal) =>
      client.get("/admin/desk/settings", deskSettingsSchema, { signal }),
    unlock: (pin: string) => client.post("/admin/desk/unlock", { pin }, deskUnlockedSchema),
  };
}
