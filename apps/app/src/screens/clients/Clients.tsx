/**
 * The client directory: search by name, phone or email, an automatic group or a booking search
 * ("Buscar por reservas"), page through, open one or add one (and send them the booking link).
 * With marketing access, clients can be selected and sent a message: "Enviar mensaje a N" makes a
 * campaign draft with them as its audience and opens it to review and send. Contacts from the
 * phone come in as a vCard file.
 */
import {
  type AdminClient,
  type CampaignCreate,
  CLIENT_SEGMENTS,
  CLIENT_SELECTION_MAX,
  type ClientBookingInviteResult,
  type ClientSegment,
} from "@sob/contracts";
import { computed, effect, List, resource, Scroll, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Button, Input, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  ActionButton,
  Avatar,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  PAGE_HEADER,
  PageTitle,
  Screen,
  HeaderActions,
} from "../../ui/kit";
import { Chip } from "../booking/parts";
import { type BookingFilter, BookingFilterSheet, bookingFilterCount } from "./BookingFilter";
import {
  ClientFormSheet,
  type ClientFormValues,
  EMPTY_CLIENT_FORM,
  type InviteChoice,
  inviteConsentChannels,
} from "./ClientForm";
import { clientsChanged } from "./changes";
import { formatShortDate } from "./dates";

const PAGE_SIZE = 30;
const SEARCH_DELAY_MS = 300;

interface Query {
  search: string;
  page: number;
  segment: ClientSegment | null;
  bookings: BookingFilter;
}

/** What is selected: picked rows, or every client the current search matches. */
type Selection = { kind: "rows"; ids: string[] } | { kind: "filter"; count: number };

/** The campaign draft "Enviar mensaje a N" opens, as the web makes it. */
export function messageDraft(
  selection: Selection,
  filter: { search?: string; segment?: ClientSegment } & BookingFilter,
): Omit<CampaignCreate, "id"> {
  const count = selection.kind === "rows" ? selection.ids.length : selection.count;
  const body = t("clients.bulk.body");
  return {
    name: t("clients.bulk.name", { count }).slice(0, 160),
    channel: "email",
    subject: t("clients.bulk.subject"),
    emailBody: body,
    smsBody: body.slice(0, 304),
    audience: {
      tags: [],
      inactiveDays: null,
      noFutureAppointments: false,
      ...(selection.kind === "filter" ? { filter } : { clientIds: selection.ids }),
    },
    trigger: "manual",
    delayMinutes: 0,
    birthdayLeadDays: 0,
    annualRule: null,
    sendWindow: null,
  };
}

/** What became of "Añadir e invitar", as the person reads it. */
export function inviteOutcome(result: ClientBookingInviteResult): string {
  if (result.status === "queued")
    return result.channel === "sms" ? t("clients.invite.sentSms") : t("clients.invite.sentEmail");
  switch (result.reason) {
    case "no_contact":
      return t("clients.invite.noContact");
    case "not_configured":
      return t("clients.invite.notConfigured");
    default:
      return t("clients.invite.noConsent");
  }
}

export function Clients() {
  const nav = useNav();
  const open = (id: string) => nav.push({ kind: "client", id });
  const canSee = () => permissions()?.clients === true;
  const canEdit = () => permissions()?.editClients === true;
  /** Campaigns are the catalog editors' (`editCatalog`), as on the web. */
  const canMessage = () => permissions()?.editCatalog === true;
  const canImport = () => permissions()?.deleteClients === true;

  const typed = signal("");
  const query = signal<Query>({ search: "", page: 1, segment: null, bookings: {} });
  const creating = signal(false);
  const filtering = signal(false);
  const selecting = signal(false);
  const selection = signal<Selection>({ kind: "rows", ids: [] });
  const composing = signal(false);
  const notice = signal<string | null>(null);

  // What is typed reaches the API once typing pauses.
  effect(() => {
    const search = typed().trim();
    const timer = setTimeout(() => {
      if (query().search !== search) setQuery({ ...untracked(query), search, page: 1 });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  /** A new search starts the selection again: "every match" means something else now. */
  function setQuery(next: Query) {
    if (next.page === 1) selection.set({ kind: "rows", ids: [] });
    query.set(next);
  }

  const filterOf = (current: Query) => ({
    ...(current.search ? { search: current.search } : {}),
    ...(current.segment ? { segment: current.segment } : {}),
    ...current.bookings,
  });

  let collected: AdminClient[] = [];
  const directory = resource(
    () => (canSee() ? query() : null),
    async (current, { signal: abort }) => {
      const result = await requireApi().admin.clients.list(
        {
          ...filterOf(current),
          page: current.page,
          pageSize: PAGE_SIZE,
          sort: "name",
          order: "asc",
        },
        abort,
      );
      // A later page adds below the ones shown; the first (a refresh, a new search) starts over.
      const kept =
        current.page === 1
          ? []
          : collected.filter((c) => !result.clients.some((r) => r.id === c.id));
      collected = [...kept, ...result.clients];
      return { ...result, clients: collected };
    },
  );
  const clients = computed(() => directory()?.clients ?? []);
  // Automatic groups computed by the server; the strip still works without the counts.
  const segments = resource(
    () => (canSee() ? true : null),
    (_, { signal: abort }) => requireApi().admin.clients.segments(undefined, abort),
  );
  function chooseSegment(segment: ClientSegment | null) {
    Haptics.selection();
    setQuery({ ...untracked(query), segment, page: 1 });
  }
  function segmentLabel(segment: ClientSegment): string {
    const counts = segments();
    const name = t(`clients.segments.${segment}`, { days: counts?.lapsedDays ?? 60 });
    const count = counts?.segments.find((entry) => entry.segment === segment)?.count;
    return count === undefined ? name : `${name} · ${count}`;
  }
  const bookingCount = () => bookingFilterCount(query().bookings);
  const hasMore = computed(() => {
    const current = directory();
    return current ? current.page * current.pageSize < current.total : false;
  });

  function loadMore() {
    if (!hasMore() || directory.loading()) return;
    query.set({ ...query(), page: query().page + 1 });
  }

  function refresh() {
    if (untracked(query).page === 1) void directory.refetch();
    else setQuery({ ...untracked(query), page: 1 });
  }

  // A client changed or deleted on their page: the directory loads again.
  let seenChange = untracked(clientsChanged);
  effect(() => {
    const changed = clientsChanged();
    if (changed === seenChange) return;
    seenChange = changed;
    untracked(refresh);
  });

  const selectedCount = () => {
    const current = selection();
    return current.kind === "rows" ? current.ids.length : current.count;
  };
  const isSelected = (id: string) => {
    const current = selection();
    return current.kind === "filter" || current.ids.includes(id);
  };
  function toggle(id: string) {
    const current = selection();
    const ids = current.kind === "rows" ? current.ids : [];
    selection.set({
      kind: "rows",
      ids: ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id],
    });
    Haptics.selection();
  }
  function selectAll() {
    const total = directory()?.total ?? 0;
    if (!total) return;
    selection.set({ kind: "filter", count: Math.min(total, CLIENT_SELECTION_MAX) });
    if (total > CLIENT_SELECTION_MAX)
      notice.set(t("clients.selectionCapped", { count: CLIENT_SELECTION_MAX }));
  }
  function stopSelecting() {
    selecting.set(false);
    selection.set({ kind: "rows", ids: [] });
    notice.set(null);
  }

  async function compose() {
    if (composing() || selectedCount() === 0) return;
    composing.set(true);
    notice.set(null);
    try {
      const campaign = await requireApi().marketing.create({
        id: crypto.randomUUID(),
        ...messageDraft(selection(), filterOf(untracked(query))),
      });
      Haptics.notification("success");
      stopSelecting();
      nav.push({ kind: "business.campaign", id: campaign.id });
    } catch (error) {
      Haptics.notification("error");
      notice.set(`${t("clients.bulk.failed")} ${failureText(error)}`);
    } finally {
      composing.set(false);
    }
  }

  async function create(values: ClientFormValues, id: string, invite: InviteChoice | null) {
    const created = await requireApi().admin.clients.create({
      id,
      name: values.name.trim(),
      phone: values.phone.trim() || null,
      email: values.email.trim() || null,
      notes: values.notes.trim() || null,
    });
    Haptics.notification("success");
    creating.set(false);
    refresh();
    open(created.id);
    if (invite) void sendInvite(created, invite, values);
  }

  /** The booking link after adding: the result is said once it is known; the client stays added. */
  async function sendInvite(client: AdminClient, invite: InviteChoice, values: ClientFormValues) {
    let text: string;
    try {
      const result = await requireApi().marketing.inviteClient(client.id, {
        requestId: crypto.randomUUID(),
        channel: invite.channel,
        name: t("clients.invite.campaignName", { name: client.name }).slice(0, 160),
        subject: t("clients.invite.subject"),
        body: t("clients.invite.body"),
        consent: inviteConsentChannels(invite, values),
      });
      text = inviteOutcome(result);
    } catch (error) {
      text = `${t("clients.invite.failed")} ${failureText(error)}`;
    }
    await AlertDialog.show({
      title: t("clients.invite.title"),
      description: text,
      actions: [{ id: "ok", label: t("clients.invite.ok"), role: "cancel" }],
    });
  }

  // The id is chosen once per sheet: a retry after a lost answer does not add the client twice.
  let pendingId = crypto.randomUUID();
  function startCreating() {
    pendingId = crypto.randomUUID();
    creating.set(true);
  }

  const headerActions = () => (
    <HeaderActions when={true}>
      <If when={canMessage() && canSee()}>
        <Button
          testID="clients-select"
          onPress={() => (selecting() ? stopSelecting() : selecting.set(true))}
          class="h-11 items-center justify-center rounded-full px-2 active:bg-muted"
        >
          <Text class="text-base font-semibold text-accent-text">
            {selecting() ? t("common.cancel") : t("clients.select")}
          </Text>
        </Button>
      </If>
      <If when={canImport() && !selecting()}>
        <Button
          testID="clients-import"
          accessibilityLabel={t("clients.import.title")}
          onPress={() => nav.push({ kind: "clientImport" })}
          class="h-11 items-center justify-center rounded-full px-2 active:bg-muted"
        >
          <Text class="text-base font-semibold text-accent-text">{t("clients.import.short")}</Text>
        </Button>
      </If>
      <If when={canEdit() && !selecting()}>
        <Button
          testID="client-add"
          accessibilityLabel={t("clients.add")}
          onPress={startCreating}
          class="h-11 min-w-11 items-center justify-center rounded-full px-2 active:bg-muted"
        >
          <Text class="text-2xl font-light text-accent-text">+</Text>
        </Button>
      </If>
    </HeaderActions>
  );

  return (
    <NavPage
      testID="clients"
      headerTitle={<PageTitle>{t("tabs.clients")}</PageTitle>}
      headerClass={PAGE_HEADER}
      headerRight={headerActions()}
      header={
        <View class="flex-row items-center justify-between border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("tabs.clients")}</Text>
          {headerActions()}
        </View>
      }
    >
      <Screen>
        <If when={permissions()} else={<Loading />}>
          <If
            when={canSee()}
            else={
              <EmptyState
                title={t("clients.noAccessTitle")}
                message={t("clients.noAccessMessage")}
              />
            }
          >
            <View class="px-4 pb-2 pt-3">
              <Input
                testID="client-search"
                accessibilityLabel={t("clients.search")}
                value={typed()}
                onChange={(event) => typed.set(event.value)}
                placeholder={t("clients.search")}
                returnKeyType="search"
                autoCapitalize="none"
                autoCorrect={false}
                class="min-h-12 rounded-(--radius-lg) border border-input bg-card px-3 text-base text-foreground placeholder:text-muted-foreground"
              />
            </View>
            <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4 pb-2">
              <Chip
                testID="client-bookings"
                selected={bookingCount() > 0}
                onPress={() => filtering.set(true)}
              >
                <Text
                  class={`text-sm font-semibold ${bookingCount() > 0 ? "text-primary-foreground" : "text-foreground"}`}
                >
                  {bookingCount() > 0
                    ? t("clients.bookings.titleCount", { count: bookingCount() })
                    : t("clients.bookings.title")}
                </Text>
              </Chip>
              <Chip
                testID="client-segment-all"
                selected={query().segment === null}
                onPress={() => chooseSegment(null)}
              >
                <Text
                  class={`text-sm font-semibold ${query().segment === null ? "text-primary-foreground" : "text-foreground"}`}
                >
                  {t("clients.segments.all")}
                </Text>
              </Chip>
              <Each of={CLIENT_SEGMENTS}>
                {(segment) => (
                  <Chip
                    testID={`client-segment-${segment()}`}
                    selected={query().segment === segment()}
                    onPress={() => chooseSegment(segment())}
                  >
                    <Text
                      class={`text-sm font-semibold ${query().segment === segment() ? "text-primary-foreground" : "text-foreground"}`}
                    >
                      {segmentLabel(segment())}
                    </Text>
                  </Chip>
                )}
              </Each>
            </Scroll>
            <If when={selecting()}>
              <View class="flex-row items-center justify-between gap-2 px-4 pb-2">
                <Text testID="clients-selection" class="text-sm text-muted-foreground">
                  {t("clients.selection", { count: selectedCount() })}
                </Text>
                <If when={selection().kind === "rows" && (directory()?.total ?? 0) > 0}>
                  <Button
                    testID="clients-select-all"
                    onPress={selectAll}
                    class="min-h-11 justify-center rounded-full px-3 active:bg-muted"
                  >
                    <Text class="text-sm font-semibold text-accent-text">
                      {t("clients.selectMatching", {
                        count: Math.min(directory()?.total ?? 0, CLIENT_SELECTION_MAX),
                      })}
                    </Text>
                  </Button>
                </If>
              </View>
            </If>
            <If when={notice()}>
              <View class="mx-4 mb-2 rounded-(--radius-lg) bg-warning-soft p-3">
                <Text class="text-sm text-warning-fg">{notice()}</Text>
              </View>
            </If>
            <If
              when={!(directory.error() && !directory())}
              else={<ErrorState error={directory.error()} onRetry={directory.refetch} />}
            >
              <If when={directory()} else={<Loading />}>
                <List
                  testID="clients-list"
                  each={clients()}
                  keyExtractor={(client) => client.id}
                  estimatedItemSize={72}
                  refreshing={
                    directory.loading() && query().page === 1 && directory() !== undefined
                  }
                  onRefresh={refresh}
                  onLoadMore={loadMore}
                  style={{ flex: 1 }}
                  contentClass="px-4 pb-6"
                  separator={() => <View class="ml-14 h-px bg-border" />}
                  empty={() => (
                    <If
                      when={query().search || query().segment || bookingCount() > 0}
                      else={
                        <EmptyState
                          title={t("clients.emptyTitle")}
                          message={t("clients.emptyMessage")}
                        />
                      }
                    >
                      <EmptyState
                        title={t("clients.noResultsTitle")}
                        message={
                          query().search
                            ? t("clients.noResultsMessage", { query: query().search })
                            : t("clients.segments.empty")
                        }
                      />
                    </If>
                  )}
                  footer={() => (
                    <If when={hasMore()}>
                      <View class="items-center py-4">
                        <Text class="text-sm text-muted-foreground">
                          {t("clients.loadingMore")}
                        </Text>
                      </View>
                    </If>
                  )}
                >
                  {(client) => (
                    <Button
                      testID={`client-${client().id}`}
                      role={selecting() ? "checkbox" : undefined}
                      selected={selecting() ? isSelected(client().id) : undefined}
                      accessibilityLabel={
                        selecting() ? t("clients.selectRow", { name: client().name }) : undefined
                      }
                      onPress={() => (selecting() ? toggle(client().id) : open(client().id))}
                      class="min-h-16 flex-row items-center gap-3 py-3 active:bg-muted"
                    >
                      <If when={selecting()}>
                        <View
                          class={`h-6 w-6 items-center justify-center rounded-full border ${
                            isSelected(client().id)
                              ? "border-primary bg-primary"
                              : "border-input bg-card"
                          }`}
                        >
                          <If when={isSelected(client().id)}>
                            <Text class="text-xs font-bold text-primary-foreground">✓</Text>
                          </If>
                        </View>
                      </If>
                      <Avatar name={client().name} size={44} />
                      <View class="flex-1 gap-0.5">
                        <Text class="text-base font-medium text-foreground line-clamp-1">
                          {client().name}
                        </Text>
                        <Text class="text-sm text-muted-foreground line-clamp-1">
                          {subtitle(client())}
                        </Text>
                      </View>
                      <If when={!selecting()}>
                        <Text class="text-2xl text-muted-foreground">›</Text>
                      </If>
                    </Button>
                  )}
                </List>
              </If>
            </If>
            <If when={selecting()}>
              <View class="border-t border-border bg-card p-4">
                <ActionButton
                  testID="clients-message"
                  label={t("clients.bulk.send", { count: selectedCount() })}
                  busy={composing()}
                  disabled={selectedCount() === 0}
                  onPress={() => void compose()}
                />
              </View>
            </If>
          </If>
        </If>
      </Screen>
      <ClientFormSheet
        open={creating()}
        title={t("clients.form.newTitle")}
        submitLabel={t("clients.form.create")}
        initial={prefill(typed())}
        invite={
          canMessage() ? { consent: canImport(), label: t("clients.invite.create") } : undefined
        }
        onClose={() => creating.set(false)}
        onSave={(values, invite) => create(values, pendingId, invite)}
      />
      <BookingFilterSheet
        open={filtering()}
        value={query().bookings}
        onClose={() => filtering.set(false)}
        onApply={(bookings) => {
          filtering.set(false);
          setQuery({ ...untracked(query), bookings, page: 1 });
        }}
      />
    </NavPage>
  );
}

/** A new client starts from what was searched: a phone, an email or a name. */
function prefill(searched: string): ClientFormValues {
  const text = searched.trim();
  if (/^\+?[\d\s-]{3,}$/.test(text)) return { ...EMPTY_CLIENT_FORM, phone: text };
  if (text.includes("@")) return { ...EMPTY_CLIENT_FORM, email: text };
  return { ...EMPTY_CLIENT_FORM, name: text };
}

/** The phone (else the email), and when they last came. */
function subtitle(client: AdminClient): string {
  const contact = client.phone ?? client.email;
  const visit = client.lastVisitAt
    ? t("clients.lastVisit", {
        date: formatShortDate(client.lastVisitAt, displayLocale(), timeZone()),
      })
    : t("clients.noVisits");
  return contact ? `${contact} · ${visit}` : visit;
}
