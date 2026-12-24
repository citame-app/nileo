/**
 * What every screen of the signed-in app reads: who the user is, what they may do, and the
 * salon (its time zone above all: the agenda shows the salon's days on any device).
 */
import { permissionsFor, type StaffPermissions } from "@sob/contracts";
import { computed, resource } from "nsh";
import { api } from "./api";

export const me = resource(api, (client) => client.me());
export const salon = resource(api, (client) => client.salon());

export const permissions = computed((): StaffPermissions | null => {
  const current = me();
  return current ? permissionsFor(current.user.role, current.accessPreset ?? null) : null;
});

export const isOwner = computed(() => me()?.user.role === "owner");

/** The salon's time zone; the device's until the salon is known. */
export const timeZone = computed(
  () => salon()?.timezone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone,
);
