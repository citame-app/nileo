import type { AppointmentStatus } from "@sob/contracts";
import { t } from "nsh/i18n";
import type { PillTone } from "../ui/kit";

export function statusLabel(status: AppointmentStatus): string {
  switch (status) {
    case "booked":
      return t("status.booked");
    case "completed":
      return t("status.completed");
    case "cancelled":
      return t("status.cancelled");
    case "no_show":
      return t("status.noShow");
  }
}

export function statusTone(status: AppointmentStatus): PillTone {
  switch (status) {
    case "booked":
      return "accent";
    case "completed":
      return "success";
    case "cancelled":
      return "neutral";
    case "no_show":
      return "warning";
  }
}
