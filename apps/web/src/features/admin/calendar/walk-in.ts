import { type CreateAppointmentRequest, phoneSchema } from "@sob/contracts";

export interface WalkInValues {
  /** "none" books the visit without writing down who comes. */
  clientMode: "existing" | "new" | "none";
  clientId: string;
  newName: string;
  newPhone: string;
  serviceIds: string[];
  staffId: string;
  startsAt: string;
  notes: string;
  /** Sent to the client with the confirmation notice. */
  clientMessage?: string;
  /** Staff and owners may book inside the minimum-notice window. */
  override: boolean;
}

export type WalkInErrors = Partial<
  Record<"client" | "phone" | "services" | "staff" | "time", "required" | "invalid">
>;

export function validateWalkIn(values: WalkInValues): WalkInErrors {
  const errors: WalkInErrors = {};
  if (
    (values.clientMode === "existing" && values.clientId === "") ||
    (values.clientMode === "new" && values.newName.trim() === "")
  ) {
    errors.client = "required";
  }
  if (
    values.clientMode === "new" &&
    values.newPhone.trim() !== "" &&
    !phoneSchema.safeParse(values.newPhone).success
  ) {
    errors.phone = "invalid";
  }
  if (values.serviceIds.length === 0) errors.services = "required";
  if (values.staffId === "") errors.staff = "required";
  if (values.startsAt === "") errors.time = "required";
  return errors;
}

/** `anonymousName` is what the calendar shows when the visit has no client. */
export function buildWalkInRequest(
  values: WalkInValues,
  anonymousName = "",
): CreateAppointmentRequest {
  const phone = values.newPhone.trim();
  const notes = values.notes.trim();
  const clientMessage = values.clientMessage?.trim();
  return {
    staffId: values.staffId,
    serviceIds: values.serviceIds,
    startsAt: values.startsAt,
    ...(values.clientMode === "existing"
      ? { clientId: values.clientId }
      : values.clientMode === "none"
        ? { client: { name: anonymousName, anonymous: true as const } }
        : { client: { name: values.newName.trim(), ...(phone ? { phone } : {}) } }),
    ...(notes ? { notes } : {}),
    ...(clientMessage ? { clientMessage } : {}),
    ...(values.override ? { override: true } : {}),
  };
}
