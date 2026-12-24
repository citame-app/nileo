import { z } from "zod";
import { idSchema, instantSchema, localDateSchema } from "./common";

/**
 * Named areas of the 3D body. The Desktop mesh stores the same codes by position in this list
 * (`apps/desktop/crates/core/src/body.rs`): append only, never reorder or rename.
 */
export const BODY_REGIONS = [
  "scalp",
  "face",
  "neck",
  "chest",
  "abdomen",
  "upper_back",
  "lower_back",
  "groin",
  "buttocks",
  "underarm_left",
  "underarm_right",
  "upper_arm_left",
  "upper_arm_right",
  "forearm_left",
  "forearm_right",
  "hand_left",
  "hand_right",
  "thigh_left",
  "thigh_right",
  "lower_leg_left",
  "lower_leg_right",
  "foot_left",
  "foot_right",
] as const;
export const bodyRegionSchema = z.enum(BODY_REGIONS);
export type BodyRegion = z.infer<typeof bodyRegionSchema>;

export const bodyTypeSchema = z.enum(["female", "male"]);
export type BodyType = z.infer<typeof bodyTypeSchema>;

export const HAIR_COLORS = [
  "black",
  "dark_brown",
  "light_brown",
  "blond",
  "red",
  "grey_white",
] as const;
export const hairColorSchema = z.enum(HAIR_COLORS);
export type HairColor = z.infer<typeof hairColorSchema>;

export const BODY_MARK_KINDS = [
  "tattoo",
  "mole",
  "scar",
  "pigmentation",
  "precaution",
  "other",
] as const;
export const bodyMarkKindSchema = z.enum(BODY_MARK_KINDS);
export type BodyMarkKind = z.infer<typeof bodyMarkKindSchema>;

/** Kinds that light-based treatments avoid unless the team says otherwise. */
export const AVOID_IPL_BY_DEFAULT: readonly BodyMarkKind[] = ["tattoo", "mole", "precaution"];

export const IPL_REACTIONS = [
  "none",
  "erythema",
  "perifollicular_edema",
  "intense",
  "burn",
] as const;
export const iplReactionSchema = z.enum(IPL_REACTIONS);
export type IplReaction = z.infer<typeof iplReactionSchema>;

export const fitzpatrickSchema = z.number().int().min(1).max(6);

export const CARE_LIMITS = {
  marksPerClient: 300,
  sessionsPerClient: 1000,
  label: 80,
  note: 2000,
  alerts: 2000,
} as const;

/**
 * Weeks between IPL hair-removal sessions suggested for a region when a session does not set
 * its own interval: hair grows back faster on the face and underarms than on the body.
 */
export const IPL_DEFAULT_INTERVAL_WEEKS: Record<BodyRegion, number> = {
  scalp: 6,
  face: 4,
  neck: 4,
  chest: 8,
  abdomen: 8,
  upper_back: 8,
  lower_back: 8,
  groin: 6,
  buttocks: 8,
  underarm_left: 6,
  underarm_right: 6,
  upper_arm_left: 8,
  upper_arm_right: 8,
  forearm_left: 8,
  forearm_right: 8,
  hand_left: 6,
  hand_right: 6,
  thigh_left: 8,
  thigh_right: 8,
  lower_leg_left: 8,
  lower_leg_right: 8,
  foot_left: 6,
  foot_right: 6,
};

const tenths = (min: number, max: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .transform((value) => Math.round(value * 10) / 10);

export const careProfileSchema = z.object({
  bodyType: bodyTypeSchema,
  fitzpatrick: fitzpatrickSchema.nullable(),
  hairColor: hairColorSchema.nullable(),
  /** General precautions: medication, photosensitivity, allergies… */
  alerts: z.string().max(CARE_LIMITS.alerts),
  /** Null until someone saves the profile. */
  updatedAt: instantSchema.nullable(),
});
export type CareProfile = z.infer<typeof careProfileSchema>;

export const careProfileInputSchema = careProfileSchema.omit({ updatedAt: true }).extend({
  /** The profile last read; a newer saved profile is reported as a conflict instead. */
  expectedUpdatedAt: instantSchema.nullable().optional(),
});
export type CareProfileInput = z.input<typeof careProfileInputSchema>;

const coordinate = z
  .number()
  .refine(
    (value) => value === 0 || Math.fround(value) !== 0,
    "Coordinate is too close to zero to store",
  );

/** A point on the body in model metres: y up, feet on y = 0, facing +z, client's left at +x. */
const bodyPoint = {
  x: coordinate.min(-2).max(2),
  y: coordinate.min(-1).max(3),
  z: coordinate.min(-2).max(2),
};

export const bodyMarkSchema = z.object({
  id: idSchema,
  region: bodyRegionSchema,
  ...bodyPoint,
  kind: bodyMarkKindSchema,
  label: z.string().min(1).max(CARE_LIMITS.label),
  note: z.string().max(CARE_LIMITS.note),
  avoidIpl: z.boolean(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export type BodyMark = z.infer<typeof bodyMarkSchema>;

export const bodyMarkInputSchema = z.object({
  region: bodyRegionSchema,
  ...bodyPoint,
  kind: bodyMarkKindSchema,
  label: z.string().trim().min(1).max(CARE_LIMITS.label),
  note: z.string().max(CARE_LIMITS.note),
  avoidIpl: z.boolean(),
  /** Null to create; the mark last read to change it. */
  expectedUpdatedAt: instantSchema.nullable().optional(),
});
export type BodyMarkInput = z.input<typeof bodyMarkInputSchema>;

const iplFields = {
  appointmentId: idSchema.nullable(),
  performedOn: localDateSchema,
  region: bodyRegionSchema,
  fitzpatrick: fitzpatrickSchema.nullable(),
  hairColor: hairColorSchema.nullable(),
  /** Cut-off filter, nm. */
  filterNm: z.number().int().min(400).max(1200).nullable(),
  /** J/cm², one decimal. */
  fluence: tenths(0.1, 60).nullable(),
  /** Pulse duration, ms, one decimal. */
  pulseMs: tenths(0.1, 200).nullable(),
  shots: z.number().int().min(0).max(20000).nullable(),
  reaction: iplReactionSchema,
  /** Weeks until the next session; null uses the region's default. */
  nextWeeks: z.number().int().min(1).max(52).nullable(),
  notes: z.string().max(CARE_LIMITS.note),
};

export const iplSessionSchema = z.object({
  id: idSchema,
  ...iplFields,
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export type IplSession = z.infer<typeof iplSessionSchema>;

export const iplSessionInputSchema = z.object({
  ...iplFields,
  expectedUpdatedAt: instantSchema.nullable().optional(),
});
export type IplSessionInput = z.input<typeof iplSessionInputSchema>;

export const clientCareSchema = z.object({
  clientId: idSchema,
  profile: careProfileSchema,
  marks: z.array(bodyMarkSchema),
  sessions: z.array(iplSessionSchema),
});
export type ClientCare = z.infer<typeof clientCareSchema>;

export const DEFAULT_CARE_PROFILE: CareProfile = {
  bodyType: "female",
  fitzpatrick: null,
  hairColor: null,
  alerts: "",
  updatedAt: null,
};

export const clientCareResponseSchema = clientCareSchema.extend({ canEdit: z.boolean() });
export type ClientCareResponse = z.infer<typeof clientCareResponseSchema>;

/** Removing an item names the version last read. */
export const careItemDeleteQuerySchema = z.object({ updatedAt: instantSchema });

/**
 * What the team must see before treating or charging a client: the general precautions of the
 * care record (allergies, medication, pregnancy…) and the body notes marked as precautions.
 * Empty when there is nothing to warn about.
 */
export function careWarnings(care: Pick<ClientCare, "profile" | "marks">): {
  alerts: string;
  precautions: string[];
} {
  const alerts = care.profile.alerts.trim();
  const precautions = care.marks
    .filter((mark) => mark.kind === "precaution")
    .map((mark) => (mark.note.trim() ? `${mark.label}: ${mark.note.trim()}` : mark.label))
    .filter((text, index, all) => all.indexOf(text) === index);
  return { alerts, precautions };
}

export const hasCareWarnings = (warnings: ReturnType<typeof careWarnings>) =>
  Boolean(warnings.alerts) || warnings.precautions.length > 0;
