import { Link } from "@tanstack/react-router";
import { SelectField } from "~/components/ui/select-field";
import { useI18n } from "~/i18n/react";
import { serializeBookingSearch } from "./search";
import type { BookingContext } from "./use-booking";

/**
 * "Profesional: Cualquiera · Cambiar" inside the time step, so choosing who does the work is not
 * a screen of its own. Changing the professional forgets the chosen slot (availability differs).
 * The full professional page (bios, several professionals for one visit) stays one link away.
 */
export function ProfessionalInline({ booking }: { booking: BookingContext }) {
  const { t } = useI18n();
  const { search, eligible } = booking;
  if (search.combinationId?.length && eligible.length <= 1) return null;
  const value = search.staff && search.staff !== "multiple" ? search.staff : "any";
  return (
    <div className="flex flex-wrap items-end gap-x-4 gap-y-2 rounded-lg border border-line bg-surface p-4">
      <div className="min-w-56 flex-1 sm:max-w-sm">
        <SelectField
          label={t("booking.summary.professional")}
          value={value}
          options={[
            { value: "any", label: t("booking.professional.any") },
            ...eligible.map((member) => ({ value: member.id, label: member.displayName })),
          ]}
          onChange={(staff) =>
            booking.go(
              "time",
              { ...search, staff, slot: undefined, slotStaff: undefined },
              { replace: true },
            )
          }
        />
      </div>
      <Link
        to="/book/professional"
        search={serializeBookingSearch(search)}
        className="inline-flex min-h-11 items-center text-sm text-accent-text underline"
      >
        {t("bookingUx.professional.profiles")}
      </Link>
    </div>
  );
}
