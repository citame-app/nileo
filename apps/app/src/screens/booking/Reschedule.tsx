/**
 * Moves an appointment: another free time of any day, optionally with another professional
 * who offers the same services. Its own time counts as free, so a move by a few minutes works.
 */
import type { CalendarAppointment } from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { api, requireApi } from "../../data/api";
import { appointmentsChanged } from "../../data/changes";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { addDays, dateIn, formatDateTime, formatDay, formatTime, sentenceCase } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  EmptyState,
  ErrorState,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Row,
  Screen,
  SectionTitle,
} from "../../ui/kit";
import { bookingProblem, DayStrip, Notice, SlotGrid, StaffChips, uniqueSlots } from "./parts";

export function Reschedule(props: { appointmentId: string }) {
  const entry = resource(
    () => props.appointmentId,
    (id, { signal: abort }) => requireApi().appointments.calendarEntry(id, abort),
  );
  return (
    <NavPage
      testID="reschedule-page"
      headerTitle={<PageTitle>{t("booking.rescheduleTitle")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border bg-background px-4 py-3">
          <Text class="text-lg font-semibold text-foreground">{t("booking.rescheduleTitle")}</Text>
        </View>
      }
    >
      <Screen>
        <If
          when={entry()}
          else={
            <If when={entry.error()} else={<Loading />}>
              <ErrorState error={entry.error()} onRetry={entry.refetch} />
            </If>
          }
        >
          {(appointment) => (
            <Mover appointment={appointment()} onStale={() => void entry.refetch()} />
          )}
        </If>
      </Screen>
    </NavPage>
  );
}

function Mover(props: { appointment: CalendarAppointment; onStale: () => void }) {
  const nav = useNav();
  const a = () => props.appointment;
  const canSeeAll = () => permissions()?.allCalendars === true;
  /** The booked services in booking order; imported lines without a service cannot be moved here. */
  const serviceIds = computed(() => {
    const ids = a().services.map((s) => s.serviceId);
    return ids.every((id): id is string => id !== null) ? ids : null;
  });

  const staff = resource(
    () => (canSeeAll() ? api() : null),
    (client, { signal: abort }) => client.staff(false, abort),
  );
  const eligibleStaff = computed(() => {
    const ids = serviceIds() ?? [];
    return (staff()?.staff ?? []).filter(
      (member) => member.id === a().staffId || ids.every((id) => member.serviceIds.includes(id)),
    );
  });
  const staffChoice = signal<string | null>(null);
  const staffId = () => staffChoice() ?? a().staffId;

  const date = signal(dateIn(new Date(a().startsAt), timeZone()));
  const slotStart = signal<string | null>(null);
  const slots = resource(
    () => {
      const ids = serviceIds();
      return ids
        ? { serviceIds: ids, staffId: staffId(), date: date(), appointmentId: a().id }
        : null;
    },
    (params, { signal: abort }) => requireApi().availability(params, abort),
  );
  const offered = computed(() => {
    const data = slots();
    return data?.date === date() ? uniqueSlots(data.slots, staffId()) : undefined;
  });
  /** The appointment's own time, when the day and professional are its own. */
  const current = () => (staffId() === a().staffId ? a().startsAt : undefined);
  const slot = computed(
    () => offered()?.find((s) => s.startsAt === slotStart() && s.startsAt !== current()) ?? null,
  );

  const busy = signal(false);
  const failure = signal<string | null>(null);

  function pickDay(day: string) {
    date.set(day);
    slotStart.set(null);
    failure.set(null);
  }

  async function confirm() {
    const chosen = slot();
    if (!chosen) return;
    busy.set(true);
    failure.set(null);
    const movedStaff = staffId() !== a().staffId ? staffId() : undefined;
    try {
      await requireApi().appointments.reschedule(a().id, a().version, chosen.startsAt, movedStaff);
      Haptics.notification("success");
      appointmentsChanged();
      nav.pop();
    } catch (error) {
      Haptics.notification("error");
      const problem = bookingProblem(error);
      failure.set(problem.message);
      if (problem.kind === "slot") {
        slotStart.set(null);
        void slots.refetch();
      }
      // Someone else changed it: show what it is now.
      if (problem.kind === "conflict") props.onStale();
    } finally {
      busy.set(false);
    }
  }

  const staffName = (id: string) => eligibleStaff().find((member) => member.id === id)?.displayName;

  return (
    <If
      when={a().status === "booked" && !a().sourceCopy && serviceIds()}
      else={
        <EmptyState title={t("booking.cannotMoveTitle")} message={t("booking.cannotMoveMessage")} />
      }
    >
      <Scroll class="flex-1" contentClass="p-4 pb-10">
        <SectionTitle>{t("booking.currently")}</SectionTitle>
        <Card>
          <Row
            title={a().clientName}
            subtitle={`${sentenceCase(formatDateTime(a().startsAt, displayLocale(), timeZone()))} · ${a().serviceNames.join(" + ")}`}
          />
        </Card>

        <If when={canSeeAll() && eligibleStaff().length > 1}>
          <SectionTitle>{t("booking.professional")}</SectionTitle>
          <StaffChips
            staff={eligibleStaff()}
            value={staffId()}
            onChange={(id) => {
              staffChoice.set(id);
              slotStart.set(null);
              Haptics.selection();
            }}
          />
        </If>

        <SectionTitle>{t("booking.newTime")}</SectionTitle>
        <DayStrip value={date()} onChange={pickDay} />
        <SlotGrid
          slots={offered()}
          loading={slots.loading()}
          error={slots.error()}
          selected={slotStart()}
          current={current()}
          onSelect={(chosen) => {
            slotStart.set(chosen.startsAt);
            failure.set(null);
            Haptics.selection();
          }}
          onRetry={slots.refetch}
          onNextDay={() => pickDay(addDays(date(), 1))}
        />

        <View class="gap-3 pt-6">
          <If when={slot()}>
            {(chosen) => (
              <Card class="gap-1 p-4">
                <Text class="text-sm text-muted-foreground">{t("booking.movesTo")}</Text>
                <Text class="text-lg font-semibold text-foreground">
                  {sentenceCase(
                    t("booking.at", {
                      day: formatDay(date(), displayLocale()),
                      time: formatTime(chosen().startsAt, displayLocale(), timeZone()),
                    }),
                  )}
                </Text>
                <If when={staffId() !== a().staffId}>
                  <Text class="text-sm text-muted-foreground">
                    {t("booking.with", { name: staffName(staffId()) ?? "" })}
                  </Text>
                </If>
              </Card>
            )}
          </If>
          <If when={failure()}>
            <Notice text={failure() ?? ""} />
          </If>
          <ActionButton
            testID="confirm-reschedule"
            label={t("booking.confirmMove")}
            busy={busy()}
            disabled={!slot()}
            onPress={() => void confirm()}
          />
        </View>
      </Scroll>
    </If>
  );
}
