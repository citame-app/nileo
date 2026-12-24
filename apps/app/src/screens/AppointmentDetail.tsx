/**
 * One appointment: who, when, what, and the day's actions on it (done, no-show, cancel with a
 * reason and a message for the client), and booking it again.
 */
import {
  type AppointmentTransition,
  type CalendarAppointment,
  type CancellationReason,
  CLIENT_MESSAGE_MAX,
  cancellationReasonSchema,
} from "@sob/contracts";
import { resource, Scroll, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../data/api";
import { appointmentsChanged, onAppointmentsChanged } from "../data/changes";
import { displayLocale } from "../data/preferences";
import { permissions, timeZone } from "../data/workspace";
import { formatDateTime, formatMoney, formatTime, sentenceCase } from "../format";
import { formatDuration } from "../ui/duration";
import { useNav } from "../nav";
import { processingRanges } from "../processing";
import {
  ActionButton,
  Avatar,
  Card,
  Divider,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Row,
  Screen,
  SectionTitle,
} from "../ui/kit";
import { Chip } from "./booking/parts";
import { Field, FormSheet, TextField } from "./catalog/shared";
import { CareAlert } from "./clients/CareAlert";
import { refreshPendingApprovals } from "./PendingApprovals";
import { statusLabel, statusTone } from "./status";

const REASONS = cancellationReasonSchema.options;

const REASON_LABEL: Record<CancellationReason, () => string> = {
  client_request: () => t("appointment.reason.client_request"),
  salon_issue: () => t("appointment.reason.salon_issue"),
  staff_unavailable: () => t("appointment.reason.staff_unavailable"),
  duplicate: () => t("appointment.reason.duplicate"),
  other: () => t("appointment.reason.other"),
};
const reasonLabel = (reason: CancellationReason) => REASON_LABEL[reason]();

export function AppointmentDetail(props: { appointmentId: string; onChanged?: () => void }) {
  const entry = resource(
    () => props.appointmentId,
    (id, { signal: abort }) => requireApi().appointments.calendarEntry(id, abort),
  );
  onAppointmentsChanged(() => entry.refetch());
  const nav = useNav();
  const pending = signal<AppointmentTransition | null>(null);
  const failure = signal<string | null>(null);
  // The cancellation sheet: why, and what the client is told.
  const cancelling = signal(false);
  const reason = signal<CancellationReason | null>(null);
  const message = signal("");

  function startCancel() {
    reason.set(null);
    message.set("");
    cancelling.set(true);
  }

  async function confirmCancel(appointment: CalendarAppointment) {
    const note = message().trim();
    const chosen = reason();
    cancelling.set(false);
    await transition(appointment, "cancelled", {
      ...(chosen ? { cancellationReason: chosen } : {}),
      ...(note ? { cancellationNote: note } : {}),
    });
  }

  // Online bookings pending confirmation: the salon accepts or rejects them.
  const deciding = signal<"accept" | "reject" | null>(null);
  const approvalMessage = signal("");
  async function decide(appointment: CalendarAppointment, decision: "accept" | "reject") {
    if (deciding()) return;
    deciding.set(decision);
    failure.set(null);
    try {
      const text = approvalMessage().trim();
      await requireApi().appointments.decideApproval(appointment.id, {
        version: appointment.version,
        decision,
        ...(text ? { message: text } : {}),
      });
      Haptics.notification("success");
      approvalMessage.set("");
      void refreshPendingApprovals();
      appointmentsChanged();
      props.onChanged?.();
      void entry.refetch();
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
      void entry.refetch();
    } finally {
      deciding.set(null);
    }
  }

  async function transition(
    appointment: CalendarAppointment,
    status: AppointmentTransition,
    cancellation: { cancellationReason?: CancellationReason; cancellationNote?: string } = {},
  ) {
    pending.set(status);
    failure.set(null);
    try {
      await requireApi().appointments.update(appointment.id, {
        version: appointment.version,
        status,
        ...cancellation,
      });
      Haptics.notification("success");
      appointmentsChanged();
      props.onChanged?.();
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
      // A stale version means someone else changed it: show what it is now.
      void entry.refetch();
    } finally {
      pending.set(null);
    }
  }

  return (
    <NavPage
      testID="appointment"
      headerTitle={<PageTitle>{t("appointment.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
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
            <Scroll class="flex-1" contentClass="p-4 pb-10">
              <View class="flex-row items-center gap-3 pb-2">
                <Avatar name={appointment().clientName} size={52} />
                <View class="flex-1 gap-1">
                  <Text class="text-xl font-display font-semibold text-foreground">
                    {appointment().clientName}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Pill
                      label={statusLabel(appointment().status)}
                      tone={statusTone(appointment().status)}
                    />
                    <If
                      when={
                        appointment().status === "booked" &&
                        appointment().approvalState === "pending"
                      }
                    >
                      <Pill label={t("approvals.pending")} tone="warning" />
                    </If>
                    <If when={appointment().overbooked}>
                      <Pill label={t("approvals.overbooked")} tone="danger" />
                    </If>
                    <If when={appointment().groupBookingId}>
                      <Pill label={t("approvals.group")} tone="accent" />
                    </If>
                  </View>
                </View>
              </View>
              <CareAlert clientId={appointment().clientId} class="mt-2" />

              <If
                when={
                  appointment().status === "booked" &&
                  appointment().approvalState === "pending" &&
                  !appointment().sourceCopy
                }
              >
                <SectionTitle>{t("approvals.pending")}</SectionTitle>
                <Card class="gap-3 p-4">
                  <Text class="text-sm text-muted-foreground">{t("approvals.lead")}</Text>
                  <TextField
                    testID="approval-message"
                    label={t("approvals.message")}
                    hint={t("approvals.messageHint")}
                    value={approvalMessage()}
                    onChange={(value) => approvalMessage.set(value)}
                    multiline
                    maxLength={CLIENT_MESSAGE_MAX}
                  />
                  <View class="flex-row gap-3">
                    <ActionButton
                      testID="approval-accept"
                      class="flex-1"
                      label={t("approvals.accept")}
                      busy={deciding() === "accept"}
                      disabled={deciding() !== null}
                      onPress={() => void decide(appointment(), "accept")}
                    />
                    <ActionButton
                      testID="approval-reject"
                      class="flex-1"
                      tone="secondary"
                      label={t("approvals.reject")}
                      busy={deciding() === "reject"}
                      disabled={deciding() !== null}
                      onPress={() => void decide(appointment(), "reject")}
                    />
                  </View>
                </Card>
              </If>

              <SectionTitle>{t("appointment.when")}</SectionTitle>
              <Card>
                <Row
                  title={sentenceCase(
                    formatDateTime(appointment().startsAt, displayLocale(), timeZone()),
                  )}
                  subtitle={t("appointment.until", {
                    time: formatTime(appointment().endsAt, displayLocale(), timeZone()),
                  })}
                />
              </Card>

              <SectionTitle>{t("appointment.services")}</SectionTitle>
              <Card>
                <Each of={appointment().services}>
                  {(service, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        title={service().name}
                        subtitle={formatDuration(service().durationMinutes)}
                        trailing={
                          <Text class="text-base text-foreground">
                            {service().priceDisplayLabel ??
                              formatMoney(
                                service().priceCents,
                                service().currency,
                                displayLocale(),
                              )}
                          </Text>
                        }
                      />
                    </View>
                  )}
                </Each>
                <Each of={processingRanges(appointment())}>
                  {(range) => (
                    <View>
                      <Divider />
                      <Text
                        testID="appointment-processing"
                        class="px-4 py-3 text-sm text-muted-foreground"
                      >
                        {t("appointment.processing", {
                          from: formatTime(range().startsAt, displayLocale(), timeZone()),
                          to: formatTime(range().endsAt, displayLocale(), timeZone()),
                        })}
                      </Text>
                    </View>
                  )}
                </Each>
              </Card>

              <If when={appointment().notes}>
                <SectionTitle>{t("appointment.notes")}</SectionTitle>
                <Card class="p-4">
                  <Text class="text-base text-foreground">{appointment().notes}</Text>
                </Card>
              </If>

              <If when={appointment().cancellation}>
                {(cancellation) => (
                  <View>
                    <SectionTitle>{t("appointment.cancellation")}</SectionTitle>
                    <Card class="gap-2 p-4">
                      <If when={cancellation().reason}>
                        {(why) => (
                          <Text class="text-base text-foreground">{reasonLabel(why())}</Text>
                        )}
                      </If>
                      <If when={cancellation().note}>
                        <View class="gap-1">
                          <Text class="text-xs text-muted-foreground">
                            {t("appointment.cancellationNote")}
                          </Text>
                          <Text class="text-base text-foreground">{cancellation().note}</Text>
                        </View>
                      </If>
                    </Card>
                  </View>
                )}
              </If>

              <If
                when={
                  permissions()?.commerce &&
                  appointment().status !== "cancelled" &&
                  !appointment().externallySettled &&
                  appointment().services.length > 0
                }
              >
                <View class="gap-3 pt-6">
                  <ActionButton
                    testID="appointment-checkout"
                    tone={appointment().status === "booked" ? "secondary" : "primary"}
                    label={t("money.checkout.viewReceipt")}
                    onPress={() =>
                      nav.push({ kind: "money.checkout", appointmentId: appointment().id })
                    }
                  />
                  <If when={appointment().hasVisitCheckout}>
                    <ActionButton
                      testID="appointment-visit"
                      tone="secondary"
                      label={t("money.visit.open")}
                      onPress={() =>
                        nav.push({ kind: "money.visit", appointmentId: appointment().id })
                      }
                    />
                  </If>
                </View>
              </If>

              <If when={failure()}>
                <View
                  class="mt-5 rounded-(--radius-lg) bg-danger-soft p-3"
                  accessibilityLiveRegion="assertive"
                >
                  <Text class="text-sm text-danger-fg">{failure()}</Text>
                </View>
              </If>

              <If when={appointment().status === "booked" && !appointment().sourceCopy}>
                <View class="gap-3 pt-6">
                  <ActionButton
                    testID="complete"
                    label={t("appointment.complete")}
                    busy={pending() === "completed"}
                    disabled={pending() !== null}
                    onPress={() => void transition(appointment(), "completed")}
                  />
                  <ActionButton
                    testID="reschedule"
                    tone="secondary"
                    label={t("appointment.reschedule")}
                    disabled={pending() !== null}
                    onPress={() =>
                      nav.push({ kind: "reschedule", appointmentId: appointment().id })
                    }
                  />
                  <View class="flex-row gap-3">
                    <ActionButton
                      class="flex-1"
                      tone="secondary"
                      label={t("appointment.noShow")}
                      busy={pending() === "no_show"}
                      disabled={pending() !== null}
                      onPress={() => void transition(appointment(), "no_show")}
                    />
                    <ActionButton
                      testID="cancel"
                      class="flex-1"
                      tone="danger"
                      label={t("appointment.cancel")}
                      busy={pending() === "cancelled"}
                      disabled={pending() !== null}
                      onPress={startCancel}
                    />
                  </View>
                </View>
              </If>
              <If
                when={
                  permissions()?.editCalendar &&
                  !appointment().sourceCopy &&
                  appointment().services.some((service) => service.serviceId)
                }
              >
                <View class="pt-3">
                  <ActionButton
                    testID="rebook"
                    tone="secondary"
                    label={t("appointment.rebook")}
                    disabled={pending() !== null}
                    onPress={() =>
                      nav.push({
                        kind: "newBooking",
                        clientId: appointment().clientId,
                        staffId: appointment().staffId,
                        serviceIds: appointment().services.flatMap((service) =>
                          service.serviceId ? [service.serviceId] : [],
                        ),
                      })
                    }
                  />
                </View>
              </If>
              <If when={appointment().sourceCopy}>
                <Text class="pt-6 text-center text-sm text-muted-foreground">
                  {t("appointment.readOnlyImport")}
                </Text>
              </If>
              <FormSheet
                open={cancelling()}
                title={t("appointment.cancelTitle")}
                onClose={() => cancelling.set(false)}
              >
                <Text class="text-sm text-muted-foreground">
                  {t("appointment.cancelMessage", { client: appointment().clientName })}
                </Text>
                <Field label={t("appointment.cancelReason")}>
                  <View
                    class="flex-row flex-wrap gap-2"
                    role="radiogroup"
                    accessibilityLabel={t("appointment.cancelReason")}
                  >
                    <Each of={REASONS}>
                      {(option) => (
                        <Chip
                          testID={`cancel-reason-${option()}`}
                          selected={reason() === option()}
                          onPress={() => {
                            reason.set(reason() === option() ? null : option());
                            Haptics.selection();
                          }}
                        >
                          <Text
                            class={`text-sm ${reason() === option() ? "font-semibold text-primary-foreground" : "text-foreground"}`}
                          >
                            {reasonLabel(option())}
                          </Text>
                        </Chip>
                      )}
                    </Each>
                  </View>
                </Field>
                <TextField
                  testID="cancel-message"
                  label={t("appointment.cancelClientMessage")}
                  hint={t("appointment.cancelClientMessageHint")}
                  value={message()}
                  onChange={(value) => message.set(value)}
                  multiline
                  maxLength={CLIENT_MESSAGE_MAX}
                />
                <ActionButton
                  testID="cancel-confirm"
                  tone="danger"
                  label={t("appointment.cancel")}
                  onPress={() => void confirmCancel(appointment())}
                />
                <ActionButton
                  tone="ghost"
                  label={t("appointment.keep")}
                  onPress={() => cancelling.set(false)}
                />
              </FormSheet>
            </Scroll>
          )}
        </If>
      </Screen>
    </NavPage>
  );
}
