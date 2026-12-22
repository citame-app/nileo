/**
 * "Buscar por reservas": narrows the directory to clients with a booking in a date range, of a
 * service, with a professional or in a status. The server evaluates it (`clientFilterFields`), the
 * same filter a campaign audience stores.
 */
import { type AppointmentStatus, appointmentStatusSchema } from "@sob/contracts";
import { resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { timeZone } from "../../data/workspace";
import { addDays, dateIn } from "../../format";
import { ActionButton } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { Chip } from "../booking/parts";
import { DateChoice } from "../catalog/shared";
import { FormSheet } from "../sales/shared";
import { activeStaff, StaffChoice } from "../staff-choice";
import { statusLabel } from "../status";

export interface BookingFilter {
  bookedFrom?: string;
  bookedTo?: string;
  serviceId?: string;
  staffId?: string;
  appointmentStatus?: AppointmentStatus;
}

/** How many parts of the booking search are set (dates count once). */
export function bookingFilterCount(filter: BookingFilter): number {
  return (
    (filter.bookedFrom || filter.bookedTo ? 1 : 0) +
    (filter.serviceId ? 1 : 0) +
    (filter.staffId ? 1 : 0) +
    (filter.appointmentStatus ? 1 : 0)
  );
}

/** The filter without empty parts, with the dates in order. */
export function cleanBookingFilter(filter: BookingFilter): BookingFilter {
  const clean: BookingFilter = {};
  let from = filter.bookedFrom;
  let to = filter.bookedTo;
  if (from && to && from > to) [from, to] = [to, from];
  if (from) clean.bookedFrom = from;
  if (to) clean.bookedTo = to;
  if (filter.serviceId) clean.serviceId = filter.serviceId;
  if (filter.staffId) clean.staffId = filter.staffId;
  if (filter.appointmentStatus) clean.appointmentStatus = filter.appointmentStatus;
  return clean;
}

const STATUSES = appointmentStatusSchema.options;

const chipText = (selected: boolean) =>
  `text-sm font-semibold ${selected ? "text-primary-foreground" : "text-foreground"}`;

export function BookingFilterSheet(props: {
  open: boolean;
  value: BookingFilter;
  onClose: () => void;
  onApply: (filter: BookingFilter) => void;
}) {
  return (
    <FormSheet open={props.open} title={t("clients.bookings.title")} onClose={props.onClose}>
      <If when={props.open}>
        <BookingFilterForm value={props.value} onApply={props.onApply} />
      </If>
    </FormSheet>
  );
}

function BookingFilterForm(props: {
  value: BookingFilter;
  onApply: (filter: BookingFilter) => void;
}) {
  const today = dateIn(new Date(), timeZone());
  const dated = signal(Boolean(props.value.bookedFrom || props.value.bookedTo));
  const from = signal(props.value.bookedFrom ?? addDays(today, -30));
  const to = signal(props.value.bookedTo ?? today);
  const serviceId = signal<string | null>(props.value.serviceId ?? null);
  const staffId = signal<string | null>(props.value.staffId ?? null);
  const status = signal<AppointmentStatus | null>(props.value.appointmentStatus ?? null);
  const services = resource(async () => {
    try {
      return (await requireApi().services()).services;
    } catch {
      return [];
    }
  });
  const staff = activeStaff();

  function apply() {
    props.onApply(
      cleanBookingFilter({
        ...(dated() ? { bookedFrom: from(), bookedTo: to() } : {}),
        serviceId: serviceId() ?? undefined,
        staffId: staffId() ?? undefined,
        appointmentStatus: status() ?? undefined,
      }),
    );
  }

  return (
    <View class="gap-4">
      <View class="-mx-4">
        <Toggle
          testID="client-bookings-dated"
          label={t("clients.bookings.dates")}
          checked={dated()}
          onChange={dated.set}
        />
      </View>
      <If when={dated()}>
        <View class="flex-row gap-3">
          <View class="flex-1 gap-1.5">
            <Text class="text-sm font-medium text-foreground">{t("clients.bookings.from")}</Text>
            <DateChoice
              testID="client-bookings-from"
              label={t("clients.bookings.from")}
              value={from()}
              onChange={from.set}
            />
          </View>
          <View class="flex-1 gap-1.5">
            <Text class="text-sm font-medium text-foreground">{t("clients.bookings.to")}</Text>
            <DateChoice
              testID="client-bookings-to"
              label={t("clients.bookings.to")}
              value={to()}
              onChange={to.set}
              min={from()}
            />
          </View>
        </View>
      </If>

      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.bookings.service")}</Text>
        <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2">
          <Chip
            testID="client-bookings-service-any"
            selected={serviceId() === null}
            onPress={() => serviceId.set(null)}
          >
            <Text class={chipText(serviceId() === null)}>{t("clients.bookings.any")}</Text>
          </Chip>
          <Each of={services() ?? []}>
            {(service) => (
              <Chip
                testID={`client-bookings-service-${service().id}`}
                selected={serviceId() === service().id}
                onPress={() => serviceId.set(service().id)}
              >
                <Text class={chipText(serviceId() === service().id)}>{service().name}</Text>
              </Chip>
            )}
          </Each>
        </Scroll>
      </View>

      <If when={staff()}>
        {(members) => (
          <StaffChoice
            testID="client-bookings-staff"
            label={t("clients.bookings.staff")}
            noneLabel={t("clients.bookings.any")}
            staff={members()}
            value={staffId()}
            onChange={staffId.set}
          />
        )}
      </If>

      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.bookings.status")}</Text>
        <View class="flex-row flex-wrap gap-2">
          <Chip
            testID="client-bookings-status-any"
            selected={status() === null}
            onPress={() => status.set(null)}
          >
            <Text class={chipText(status() === null)}>{t("clients.bookings.any")}</Text>
          </Chip>
          <Each of={STATUSES}>
            {(value) => (
              <Chip
                testID={`client-bookings-status-${value()}`}
                selected={status() === value()}
                onPress={() => status.set(value())}
              >
                <Text class={chipText(status() === value())}>{statusLabel(value())}</Text>
              </Chip>
            )}
          </Each>
        </View>
      </View>

      <ActionButton
        testID="client-bookings-apply"
        label={t("clients.bookings.apply")}
        onPress={apply}
      />
      <ActionButton
        testID="client-bookings-clear"
        tone="ghost"
        label={t("clients.bookings.clear")}
        onPress={() => props.onApply({})}
      />
    </View>
  );
}
