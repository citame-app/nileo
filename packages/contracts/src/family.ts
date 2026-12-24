import { z } from "zod";
import { idSchema } from "./common";

/**
 * People a client books for (children, partners, parents, friends). They have no login and no
 * record of their own: the client who books pays, receives the notices and spends their passes.
 */
export const FAMILY_MEMBERS_MAX = 20;
export const familyRelationshipSchema = z.enum([
  "child",
  "partner",
  "parent",
  "relative",
  "friend",
  "other",
]);
export type FamilyRelationship = z.infer<typeof familyRelationshipSchema>;

export const familyMemberSchema = z.object({
  id: idSchema,
  name: z.string(),
  relationship: familyRelationshipSchema,
});
export type FamilyMember = z.infer<typeof familyMemberSchema>;

export const familyMembersSchema = z.object({ members: z.array(familyMemberSchema) });
export type FamilyMembers = z.infer<typeof familyMembersSchema>;

export const saveFamilyMemberSchema = z.object({
  name: z.string().trim().min(1).max(120),
  relationship: familyRelationshipSchema,
});
export type SaveFamilyMember = z.infer<typeof saveFamilyMemberSchema>;

/** Who receives the service when it was booked for someone else; the name is a snapshot. */
export const appointmentAttendeeSchema = z.object({
  id: idSchema.nullable(),
  name: z.string(),
});
export type AppointmentAttendee = z.infer<typeof appointmentAttendeeSchema>;
