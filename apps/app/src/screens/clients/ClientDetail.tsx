/**
 * One client: how to reach them, their appointments ahead and behind, their notes, tags and
 * booking access, care sheet and photos, and what to do next (book, message, fix their details,
 * delete them).
 */

import { ApiError } from "@sob/api-client";
import type {
  AdminClient,
  Appointment,
  ClientContactDetails,
  UpdateClientRequest,
} from "@sob/contracts";
import { computed, openUrl, resource, Scroll, signal, Text, View } from "nsh";
import { AlertDialog, Button, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { formatDateTime, formatMoney, sentenceCase } from "../../format";
import { useNav } from "../../nav";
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
} from "../../ui/kit";
import { ClientSalesSummary } from "../sales/ClientSalesSummary";
import { statusLabel, statusTone } from "../status";
import { CareSection } from "./Care";
import {
  birthdayText,
  ClientFormSheet,
  type ClientFormValues,
  FormMessage,
  parseBirthday,
} from "./ClientForm";
import { accessLabel, ControlsSheet } from "./Controls";
import { markClientsChanged } from "./changes";
import { formatShortDate } from "./dates";
import { PhotosSection } from "./Photos";

/** Past appointments shown before "show all". */
const PAST_SHOWN = 10;

export function ClientDetail(props: { id: string }) {
  const nav = useNav();
  const detail = resource(
    () => props.id,
    (id) => requireApi().admin.clients.get(id),
  );
  const controls = resource(
    () => props.id,
    (id) => requireApi().admin.clients.controls(id),
  );
  // Completed visits and, for whoever reads the money, what the client has paid over time.
  const lifetime = resource(
    () => props.id,
    (id) =>
      requireApi()
        .admin.clients.lifetime(id)
        .catch(() => null),
  );
  const editing = signal(false);
  const editingControls = signal(false);
  const deleting = signal(false);
  const failure = signal<string | null>(null);
  const allPast = signal(false);

  const can = (flag: "editClients" | "editCalendar" | "deleteClients") =>
    permissions()?.[flag] === true;

  const split = computed(() => {
    const appointments = detail()?.appointments ?? [];
    const now = Date.now();
    const upcoming = appointments
      .filter((a) => a.status === "booked" && Date.parse(a.endsAt) >= now)
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    // The API sends them newest first.
    const past = appointments.filter((a) => !upcoming.includes(a));
    return { upcoming, past };
  });
  const pastShown = () => (allPast() ? split().past : split().past.slice(0, PAST_SHOWN));

  async function reach(url: string) {
    failure.set(null);
    try {
      const { opened } = await openUrl(url);
      if (!opened) failure.set(t("clients.openFailed"));
    } catch {
      failure.set(t("clients.openFailed"));
    }
  }

  async function save(client: AdminClient, values: ClientFormValues) {
    const changes = changesFrom(client, values);
    if (!changes) throw new FormMessage(t("clients.form.noChanges"));
    try {
      await requireApi().admin.clients.update(client.id, changes);
    } catch (error) {
      if (failureKind(error) !== "conflict") throw error;
      // Someone changed the client meanwhile: show what it is now rather than overwrite it.
      Haptics.notification("error");
      editing.set(false);
      failure.set(failureText(error));
      await detail.refetch();
      return;
    }
    Haptics.notification("success");
    editing.set(false);
    failure.set(null);
    markClientsChanged();
    await detail.refetch();
  }

  async function remove(client: AdminClient) {
    if (deleting()) return;
    const { action } = await AlertDialog.show({
      title: t("clients.delete.title", { name: client.name }),
      description: t("clients.delete.message"),
      actions: [
        { id: "keep", label: t("clients.delete.keep"), role: "cancel" },
        { id: "delete", label: t("clients.delete.confirm"), role: "destructive" },
      ],
    });
    if (action !== "delete") return;
    deleting.set(true);
    failure.set(null);
    try {
      await requireApi().admin.clients.remove(client.id);
      Haptics.notification("success");
      markClientsChanged();
      nav.pop();
    } catch (error) {
      Haptics.notification("error");
      failure.set(
        error instanceof ApiError && error.code === "has_future_appointments"
          ? t("clients.delete.hasFuture")
          : failureText(error),
      );
    } finally {
      deleting.set(false);
    }
  }

  const editButton = (
    <If when={detail() && can("editClients")}>
      <Button
        testID="client-edit"
        onPress={() => editing.set(true)}
        class="h-11 items-center justify-center rounded-full px-2 active:bg-muted"
      >
        <Text class="text-base font-semibold text-accent-text">{t("clients.edit")}</Text>
      </Button>
    </If>
  );

  return (
    <NavPage
      testID="client"
      headerTitle={<PageTitle>{detail()?.client.name ?? t("clients.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If
          when={detail()}
          else={
            <If when={detail.error()} else={<Loading />}>
              <ErrorState error={detail.error()} onRetry={detail.refetch} />
            </If>
          }
        >
          {(loaded) => (
            <Scroll class="flex-1" contentClass="p-4 pb-12">
              <View class="items-center gap-2 pb-2 pt-2">
                <Avatar name={loaded().client.name} size={72} />
                <Text class="text-center text-2xl font-semibold text-foreground">
                  {loaded().client.name}
                </Text>
                <Text class="text-center text-sm text-muted-foreground">
                  {visitsLabel(loaded().client.appointmentCount)}
                  {" · "}
                  {t("clients.since", {
                    date: formatShortDate(loaded().client.createdAt, displayLocale(), timeZone()),
                  })}
                </Text>
                <If when={lifetime()}>
                  {(figures) => (
                    <View testID="client-lifetime" class="flex-row justify-center gap-6 pt-1">
                      <View class="items-center">
                        <Text class="text-lg font-semibold text-foreground">
                          {String(figures().visits)}
                        </Text>
                        <Text class="text-xs text-muted-foreground">
                          {t("clients.lifetime.visits")}
                        </Text>
                      </View>
                      <If when={figures().netCents !== null}>
                        <View
                          class="items-center"
                          accessibilityHint={t("clients.lifetime.revenueHelp")}
                        >
                          <Text
                            testID="client-lifetime-revenue"
                            class="text-lg font-semibold text-foreground"
                          >
                            {formatMoney(figures().netCents ?? 0, "EUR", displayLocale())}
                          </Text>
                          <Text class="text-xs text-muted-foreground">
                            {t("clients.lifetime.revenue")}
                          </Text>
                        </View>
                      </If>
                    </View>
                  )}
                </If>
                <If
                  when={
                    (controls()?.tags ?? loaded().client.tags ?? []).length > 0 ||
                    (controls() && controls()?.bookingAccess !== "normal")
                  }
                >
                  <View class="flex-row flex-wrap justify-center gap-1.5 pt-1">
                    <If when={controls() && controls()?.bookingAccess !== "normal"}>
                      <Pill
                        label={accessLabel(controls()?.bookingAccess ?? "normal")}
                        tone={controls()?.bookingAccess === "blocked" ? "danger" : "success"}
                      />
                    </If>
                    <Each of={controls()?.tags ?? loaded().client.tags ?? []}>
                      {(tag) => <Pill label={tag()} tone="accent" />}
                    </Each>
                  </View>
                </If>
                {editButton}
                <If when={can("editClients") && controls()}>
                  <Button
                    testID="client-controls"
                    onPress={() => editingControls.set(true)}
                    class="min-h-11 justify-center rounded-full px-3 active:bg-muted"
                  >
                    <Text class="text-sm font-semibold text-accent-text">
                      {t("clients.controls.edit")}
                    </Text>
                  </Button>
                </If>
              </View>

              <ContactActions client={loaded().client} onReach={(url) => void reach(url)} />

              <If when={failure()}>
                <View
                  class="mt-4 rounded-(--radius-lg) bg-danger-soft p-3"
                  accessibilityLiveRegion="assertive"
                >
                  <Text class="text-sm text-danger-fg">{failure()}</Text>
                </View>
              </If>

              <View class="flex-row gap-3 pt-5">
                <If when={can("editCalendar")}>
                  <ActionButton
                    testID="client-new-booking"
                    class="flex-1"
                    label={t("clients.newBooking")}
                    onPress={() => nav.push({ kind: "newBooking", clientId: props.id })}
                  />
                </If>
                <ActionButton
                  testID="client-message"
                  class="flex-1"
                  tone="secondary"
                  label={t("clients.message")}
                  onPress={() => nav.push({ kind: "conversation", clientId: props.id })}
                />
              </View>

              <SectionTitle>{t("clients.contact")}</SectionTitle>
              <Card>
                <If
                  when={
                    loaded().client.phone ||
                    loaded().client.email ||
                    detailFacts(loaded().client).length > 0
                  }
                  else={<Row title={t("clients.noContact")} />}
                >
                  <If when={loaded().client.phone}>
                    {(phone) => (
                      <Row
                        title={phone()}
                        subtitle={t("clients.form.phone")}
                        onPress={() => void reach(telUrl(phone()))}
                      />
                    )}
                  </If>
                  <If when={loaded().client.phone && loaded().client.email}>
                    <Divider />
                  </If>
                  <If when={loaded().client.email}>
                    {(email) => (
                      <Row
                        title={email()}
                        subtitle={t("clients.form.email")}
                        onPress={() => void reach(`mailto:${email()}`)}
                      />
                    )}
                  </If>
                  <Each of={detailFacts(loaded().client)}>
                    {(fact, index) => (
                      <View>
                        <If when={index() > 0 || loaded().client.phone || loaded().client.email}>
                          <Divider />
                        </If>
                        <Row title={fact().value} subtitle={fact().label} />
                      </View>
                    )}
                  </Each>
                </If>
              </Card>

              <If when={loaded().client.notes}>
                <SectionTitle>{t("clients.notes")}</SectionTitle>
                <Card class="p-4">
                  <Text testID="client-notes" class="text-base text-foreground">
                    {loaded().client.notes}
                  </Text>
                </Card>
              </If>

              <CareSection clientId={props.id} />
              <PhotosSection clientId={props.id} />
              <ClientSalesSummary clientId={props.id} name={loaded().client.name} />

              <SectionTitle>{t("clients.upcoming")}</SectionTitle>
              <AppointmentList
                appointments={split().upcoming}
                empty={t("clients.noUpcoming")}
                onOpen={(id) => nav.push({ kind: "appointment", id })}
              />

              <SectionTitle>{t("clients.past")}</SectionTitle>
              <AppointmentList
                appointments={pastShown()}
                empty={t("clients.noPast")}
                onOpen={(id) => nav.push({ kind: "appointment", id })}
              />
              <If when={!allPast() && split().past.length > PAST_SHOWN}>
                <View class="items-center pt-3">
                  <Button
                    testID="client-past-all"
                    onPress={() => allPast.set(true)}
                    class="min-h-11 justify-center rounded-full border border-input px-4 active:bg-muted"
                  >
                    <Text class="text-sm font-semibold text-accent-text">
                      {t("clients.showAll", { count: split().past.length })}
                    </Text>
                  </Button>
                </View>
              </If>

              <If when={can("deleteClients")}>
                <View class="pt-8">
                  <ActionButton
                    testID="client-delete"
                    tone="danger"
                    label={t("clients.delete.action")}
                    busy={deleting()}
                    onPress={() => void remove(loaded().client)}
                  />
                </View>
              </If>
            </Scroll>
          )}
        </If>
      </Screen>
      <If when={detail()}>
        {(loaded) => (
          <ClientFormSheet
            open={editing()}
            title={t("clients.form.editTitle")}
            submitLabel={t("clients.form.save")}
            initial={{
              name: loaded().client.name,
              phone: loaded().client.phone ?? "",
              email: loaded().client.email ?? "",
              notes: loaded().client.notes ?? "",
              address: loaded().client.contactDetails?.address ?? "",
              taxId: loaded().client.contactDetails?.taxId ?? "",
              birthday: birthdayText(loaded().client.contactDetails?.birthday),
            }}
            emailEditable={loaded().client.emailEditable === true}
            details={loaded().client.detailsVersion !== undefined}
            onClose={() => editing.set(false)}
            onSave={(values) => save(loaded().client, values)}
          />
        )}
      </If>
      <If when={controls()}>
        {(current) => (
          <ControlsSheet
            open={editingControls()}
            controls={current()}
            onClose={() => editingControls.set(false)}
            onSaved={(saved, message) => {
              editingControls.set(false);
              failure.set(message);
              markClientsChanged();
              if (saved) controls.mutate(saved);
              else void controls.refetch();
            }}
          />
        )}
      </If>
    </NavPage>
  );
}

/**
 * The PATCH body for what the form changed; null when nothing did. Every save names the
 * `updatedAt` the form showed (`expectedUpdatedAt`): the API refuses it (409) if the client changed
 * since, which keeps a stale form from overwriting someone else's edit. When the salon owns the
 * email, the email change always goes too, under the same check. The extra contact details go as
 * a whole with the `detailsVersion` shown.
 */
export function changesFrom(
  client: AdminClient,
  values: ClientFormValues,
): UpdateClientRequest | null {
  const changes: UpdateClientRequest = {};
  const name = values.name.trim();
  if (name !== client.name) changes.name = name;
  const phone = values.phone.trim() || null;
  if (phone !== client.phone) changes.phone = phone;
  const notes = values.notes.trim() ? values.notes : null;
  if (notes !== client.notes) changes.notes = notes;
  const email = values.email.trim() || null;
  const emailChanged = email !== client.email;
  const details = detailsFrom(client, values, changes.name !== undefined);
  if (details) {
    changes.contactDetails = details;
    changes.detailsVersion = client.detailsVersion;
  }
  if (
    !changes.name &&
    changes.phone === undefined &&
    changes.notes === undefined &&
    !details &&
    !emailChanged
  )
    return null;
  changes.expectedUpdatedAt = client.updatedAt;
  if (client.emailEditable)
    changes.emailChange = {
      email: emailChanged ? email : client.email,
      expectedUpdatedAt: client.updatedAt,
    };
  return changes;
}

/** The contact details the form changed, as the whole object the API replaces; null: unchanged. */
function detailsFrom(
  client: AdminClient,
  values: ClientFormValues,
  renamed: boolean,
): ClientContactDetails | null {
  if (client.detailsVersion === undefined) return null;
  const current = client.contactDetails ?? {};
  const address = values.address.trim();
  const taxId = values.taxId.trim();
  const birthday = parseBirthday(values.birthday) ?? null;
  const same =
    address === (current.address ?? "") &&
    taxId === (current.taxId ?? "") &&
    birthdayText(birthday) === birthdayText(current.birthday);
  if (same) return null;
  // A new name replaces the first and last names it was made of.
  const { address: _a, taxId: _t, birthday: _b, ...rest } = current;
  const kept = renamed ? { ...rest, firstName: undefined, lastName: undefined } : rest;
  const next: ClientContactDetails = Object.fromEntries(
    Object.entries(kept).filter(([, value]) => value !== undefined),
  );
  if (address) next.address = address;
  if (taxId) next.taxId = taxId;
  if (birthday) next.birthday = birthday;
  return next;
}

/** Birthday, address and tax id, as the contact card lists them. */
function detailFacts(client: AdminClient): { id: string; label: string; value: string }[] {
  const details = client.contactDetails;
  if (!details) return [];
  const facts: { id: string; label: string; value: string }[] = [];
  if (details.birthday)
    facts.push({
      id: "birthday",
      label: t("clients.form.birthday"),
      value: birthdayText(details.birthday),
    });
  if (details.address)
    facts.push({ id: "address", label: t("clients.form.address"), value: details.address });
  if (details.taxId)
    facts.push({ id: "taxId", label: t("clients.form.taxId"), value: details.taxId });
  return facts;
}

function ContactActions(props: { client: AdminClient; onReach: (url: string) => void }) {
  const actions = () => {
    const list: { id: string; label: string; url: string }[] = [];
    const phone = props.client.phone;
    if (phone) {
      list.push({ id: "call", label: t("clients.call"), url: telUrl(phone) });
      list.push({ id: "whatsapp", label: t("clients.whatsapp"), url: whatsappUrl(phone) });
      list.push({ id: "sms", label: t("clients.sms"), url: `sms:${dialable(phone)}` });
    }
    if (props.client.email)
      list.push({ id: "email", label: t("clients.email"), url: `mailto:${props.client.email}` });
    return list;
  };
  return (
    <If when={actions().length > 0}>
      <View class="flex-row justify-center gap-3 pt-4">
        <Each of={actions()}>
          {(action) => (
            <Button
              testID={`client-${action().id}`}
              onPress={() => props.onReach(action().url)}
              class="min-h-14 min-w-18 flex-1 items-center justify-center gap-1 rounded-(--radius-lg) bg-secondary px-2 py-2 active:opacity-80"
            >
              <Text class="text-sm font-semibold text-secondary-foreground">{action().label}</Text>
            </Button>
          )}
        </Each>
      </View>
    </If>
  );
}

function AppointmentList(props: {
  appointments: Appointment[];
  empty: string;
  onOpen: (id: string) => void;
}) {
  return (
    <Card>
      <If
        when={props.appointments.length > 0}
        else={
          <View class="px-4 py-4">
            <Text class="text-sm text-muted-foreground">{props.empty}</Text>
          </View>
        }
      >
        <Each of={props.appointments}>
          {(appointment, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <Row
                testID={`client-appointment-${appointment().id}`}
                title={sentenceCase(
                  formatDateTime(appointment().startsAt, displayLocale(), timeZone()),
                )}
                subtitle={appointment()
                  .services.map((service) => service.name)
                  .join(" · ")}
                trailing={
                  <Pill
                    label={statusLabel(appointment().status)}
                    tone={statusTone(appointment().status)}
                  />
                }
                onPress={() => props.onOpen(appointment().id)}
              />
            </View>
          )}
        </Each>
      </If>
    </Card>
  );
}

function visitsLabel(count: number): string {
  return count === 1 ? t("clients.visitsOne") : t("clients.visitsOther", { count });
}

/** The number as a dialer takes it: digits and a leading +. */
function dialable(phone: string): string {
  const trimmed = phone.trim();
  return (trimmed.startsWith("+") ? "+" : "") + trimmed.replace(/\D/g, "");
}

function telUrl(phone: string): string {
  return `tel:${dialable(phone)}`;
}

/** wa.me wants the full international number without +; a bare 9-digit number is Spanish. */
function whatsappUrl(phone: string): string {
  const number = dialable(phone);
  const international = number.startsWith("+")
    ? number.slice(1)
    : number.startsWith("00")
      ? number.slice(2)
      : number.length === 9
        ? `34${number}`
        : number;
  return `https://wa.me/${international}`;
}
