import { z } from "zod";
import { idSchema } from "./common";

/** Front-desk mode: the desktop app locks when unused and each person unlocks it with a PIN. */
export const DESK_IDLE_DEFAULT_MINUTES = 2;
/** A four-digit PIN falls to brute force anyway; this only keeps a stolen copy from being free. */
export const DESK_PIN_ITERATIONS = 10_000;

export const deskPinSchema = z.string().regex(/^\d{4}$/, "The PIN has four digits");

export const deskSettingsSchema = z.object({
  enabled: z.boolean(),
  idleMinutes: z.number().int().min(1).max(60),
});
export type DeskSettings = z.infer<typeof deskSettingsSchema>;

/** Who can unlock the desk and whether they already have a PIN; for the team page. */
export const deskTeamSchema = deskSettingsSchema.extend({
  members: z.array(
    z.object({
      staffId: idSchema,
      displayName: z.string(),
      /** Only people with their own login can unlock: changes are recorded under it. */
      hasAccount: z.boolean(),
      hasPin: z.boolean(),
    }),
  ),
});
export type DeskTeam = z.infer<typeof deskTeamSchema>;

/** Without a PIN a new random one is chosen. */
export const deskPinInputSchema = z.strictObject({ pin: deskPinSchema.optional() });
export const deskUnlockSchema = z.strictObject({ pin: deskPinSchema });
export const deskUnlockedSchema = z.object({ staffId: idSchema, displayName: z.string() });
export type DeskUnlocked = z.infer<typeof deskUnlockedSchema>;
export const deskPinRevealSchema = z.object({ pin: deskPinSchema });

/** What a front-desk device needs to unlock, also without a connection. */
export const deskOperatorsSchema = deskSettingsSchema.extend({
  operators: z.array(
    z.object({
      staffId: idSchema,
      displayName: z.string(),
      portraitVersion: idSchema.optional(),
      /** PBKDF2-SHA256 of the PIN, base64. */
      salt: z.string(),
      hash: z.string(),
      iterations: z.number().int().positive(),
    }),
  ),
});
export type DeskOperators = z.infer<typeof deskOperatorsSchema>;

/** Header with the professional who unlocked the desk; requests then act as them. */
export const DESK_OPERATOR_HEADER = "x-sob-operator";
