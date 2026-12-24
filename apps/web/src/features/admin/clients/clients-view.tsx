import {
  type AdminClient,
  appointmentStatusSchema,
  CLIENT_LAPSED_DAYS_DEFAULT,
  CLIENT_SELECTION_MAX,
  type ClientSegment,
} from "@sob/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createColumnHelper } from "@tanstack/react-table";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { DataTable, type DataTableFeatures } from "~/components/ui/data-table";
import { TextField } from "~/components/ui/field";
import { UserIcon } from "~/components/ui/icons";
import { SelectField } from "~/components/ui/select-field";
import { EmptyState, ErrorState } from "~/components/ui/states";
import type { Translator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { adminServicesQuery, adminStaffQuery, clientsQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, formatNumber, formatPhone, localDateOf } from "~/lib/format";
import { useDebounced } from "../use-debounced";
import { ChainClientFinder, useChainClientCentres } from "./chain-clients";
import {
  type ClientsSearch,
  searchToFilter,
  searchToQuery,
  sortingToSearch,
  withoutFilters,
} from "./search";

const helper = createColumnHelper<DataTableFeatures, AdminClient>();

export function segmentLabel(t: Translator, segment: ClientSegment, lapsedDays?: number) {
  return segment === "lapsed"
    ? t("segments.lapsed", { days: lapsedDays ?? CLIENT_LAPSED_DAYS_DEFAULT })
    : t(`segments.${segment}`);
}

/** The bulk selection: explicit rows, or every match of the current filter. */
type Selection = { kind: "rows"; ids: Set<string> } | { kind: "filter"; count: number };

export function ClientsView({
  search,
  onSearchChange,
  onOpenClient,
  onComposeCampaign,
  canImport = false,
  emptyActions,
}: {
  search: ClientsSearch;
  onSearchChange: (search: ClientsSearch) => void;
  onOpenClient: (id: string) => void;
  /** Present when the viewer can write campaigns: opens the new draft. */
  onComposeCampaign?: (campaignId: string) => void;
  canImport?: boolean;
  /** Shown in the empty state of a salon without clients: "New client", "Import CSV". */
  emptyActions?: ReactNode;
}) {
  const { t, locale, timeZone } = useI18n();
  const query = useQuery(clientsQuery(searchToQuery(search)));
  const [tab, setTab] = useState<"list" | "groups" | "chain">("list");
  const chain = useChainClientCentres();
  const inChain = Boolean(chain.data?.centres.length);
  const groups = useQuery({
    queryKey: ["admin", "clients", "groups"],
    queryFn: () => api().admin.clients.groups(),
    enabled: tab === "groups",
  });
  const [lapsedDraft, setLapsedDraft] = useState(String(CLIENT_LAPSED_DAYS_DEFAULT));
  const lapsedDays = Number(lapsedDraft) >= 1 ? Number(lapsedDraft) : CLIENT_LAPSED_DAYS_DEFAULT;
  const segments = useQuery({
    queryKey: ["admin", "clients", "segments", lapsedDays],
    queryFn: () => api().admin.clients.segments(lapsedDays),
    enabled: tab === "groups",
  });
  const [text, setText] = useState(search.q ?? "");
  const debounced = useDebounced(text.trim(), 300);
  const [bookingsOpen, setBookingsOpen] = useState(false);
  const filterKey = JSON.stringify(searchToFilter(search));
  const [selection, setSelection] = useState<Selection>({ kind: "rows", ids: new Set() });
  // A changed filter changes what "every match" means: start the selection again.
  const previousFilter = useRef(filterKey);
  useEffect(() => {
    if (previousFilter.current === filterKey) return;
    previousFilter.current = filterKey;
    setSelection({ kind: "rows", ids: new Set() });
  }, [filterKey]);
  const selectedCount = selection.kind === "rows" ? selection.ids.size : selection.count;

  // Only a changed text draft navigates; other URL filters retain their current state.
  const previousTerm = useRef(debounced);
  useEffect(() => {
    if (previousTerm.current === debounced) return;
    previousTerm.current = debounced;
    if (debounced === (search.q ?? "")) return;
    const { q: _drop, ...rest } = search;
    onSearchChange({ ...rest, ...(debounced ? { q: debounced } : {}), page: 1 });
  }, [debounced, search, onSearchChange]);

  const compose = useMutation({
    mutationFn: async () => {
      const filter = searchToFilter(search);
      const body = t("marketing.customBody");
      const campaign = await api().marketing.create({
        id: crypto.randomUUID(),
        name: t("clients.messageName", { count: selectedCount }).slice(0, 160),
        channel: "email",
        subject: t("marketing.customSubject"),
        emailBody: body,
        smsBody: body.slice(0, 304),
        audience: {
          tags: [],
          inactiveDays: null,
          noFutureAppointments: false,
          ...(selection.kind === "filter" ? { filter } : { clientIds: [...selection.ids] }),
        },
        trigger: "manual",
        delayMinutes: 0,
        birthdayLeadDays: 0,
        annualRule: null,
        sendWindow: null,
      });
      return campaign.id;
    },
    onSuccess: (id) => onComposeCampaign?.(id),
  });

  const rows = query.data?.clients ?? [];
  const rowSelection = selection.kind === "rows" ? selection.ids : null;
  const toggle = (id: string, checked: boolean) =>
    setSelection((current) => {
      const ids = new Set(current.kind === "rows" ? current.ids : []);
      if (checked) ids.add(id);
      else ids.delete(id);
      return { kind: "rows", ids };
    });
  const pageSelected = rows.length > 0 && rows.every((row) => rowSelection?.has(row.id));

  // toggle only reads setSelection.
  const columns = useMemo(
    () =>
      helper.columns([
        ...(onComposeCampaign
          ? [
              helper.display({
                id: t("clients.select"),
                enableSorting: false,
                meta: { cardLead: true },
                header: () => (
                  <Checkbox
                    className="size-5"
                    aria-label={t("clients.selectPage")}
                    checked={selection.kind === "filter" || pageSelected}
                    disabled={selection.kind === "filter"}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setSelection((current) => {
                        const ids = new Set(current.kind === "rows" ? current.ids : []);
                        for (const row of rows) {
                          if (checked) ids.add(row.id);
                          else ids.delete(row.id);
                        }
                        return { kind: "rows", ids };
                      });
                    }}
                  />
                ),
                cell: (c) => (
                  <label className="-m-2 inline-flex size-11 cursor-pointer items-center justify-center">
                    <Checkbox
                      className="size-5"
                      aria-label={t("clients.selectRow", { name: c.row.original.name })}
                      checked={selection.kind === "filter" || Boolean(rowSelection?.has(c.row.id))}
                      disabled={selection.kind === "filter"}
                      onChange={(event) => toggle(c.row.id, event.currentTarget.checked)}
                    />
                  </label>
                ),
              }),
            ]
          : []),
        helper.accessor("name", {
          id: "name",
          header: t("clients.col.name"),
          meta: { cardTitle: true },
        }),
        helper.accessor("phone", {
          id: "phone",
          header: t("clients.col.phone"),
          enableSorting: false,
          meta: { cardSkipEmpty: true },
          cell: (c) => {
            const phone = c.getValue();
            return phone ? formatPhone(phone) : "-";
          },
        }),
        helper.accessor("email", {
          id: "email",
          header: t("clients.col.email"),
          enableSorting: false,
          meta: { hideOnCard: true },
          cell: (c) => c.getValue() ?? "-",
        }),
        helper.accessor("appointmentCount", {
          id: "visits",
          header: t("clients.col.visits"),
          enableSorting: false,
          meta: { numeric: true, hideOnCard: true },
          cell: (c) => formatNumber(c.getValue(), locale),
        }),
        helper.accessor("lastVisitAt", {
          id: "lastVisitAt",
          header: t("clients.col.lastVisit"),
          cell: (c) => {
            const value = c.getValue();
            return value ? (
              formatDateWithYear(localDateOf(value, timeZone), locale)
            ) : (
              <span className="text-muted">{t("clients.never")}</span>
            );
          },
        }),
        helper.accessor("createdAt", {
          id: "createdAt",
          header: t("clients.col.since"),
          meta: { hideOnCard: true },
          cell: (c) => formatDateWithYear(localDateOf(c.getValue(), timeZone), locale),
        }),
      ]),
    [t, locale, timeZone, onComposeCampaign, selection, rowSelection, pageSelected, rows],
  );

  const hasSearch = Boolean(search.q);
  const data = query.data;
  const hasBookingSearch = Boolean(
    search.bookedFrom ||
    search.bookedTo ||
    search.serviceId ||
    search.staffId ||
    search.appointmentStatus,
  );

  const toolbar = (
    <div className="flex flex-wrap items-end gap-3">
      <TextField
        label={t("clients.search")}
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t("clients.search.hint")}
        autoComplete="off"
        className="min-w-0 flex-1 basis-44 sm:max-w-sm"
      />
      <Button
        variant="secondary"
        aria-expanded={bookingsOpen}
        onClick={() => setBookingsOpen((open) => !open)}
      >
        {t("clients.bookings.title")}
      </Button>
    </div>
  );

  return (
    <>
      <nav className="commerce-section-nav" aria-label={t("clients.title")}>
        <button type="button" aria-pressed={tab === "list"} onClick={() => setTab("list")}>
          {t("clients.table")}
        </button>
        <button type="button" aria-pressed={tab === "groups"} onClick={() => setTab("groups")}>
          {t("pos.clientGroups")}
        </button>
        {inChain && (
          <button type="button" aria-pressed={tab === "chain"} onClick={() => setTab("chain")}>
            {t("chain.clients.tab")}
          </button>
        )}
      </nav>
      {tab === "list" && (search.group || search.segment || hasBookingSearch) && (
        <div className="mb-4 flex flex-wrap items-center gap-3">
          {search.group && <span className="font-semibold">{search.group}</span>}
          {search.segment && (
            <span className="font-semibold">
              {t("segments.filter", {
                name: segmentLabel(t, search.segment, search.lapsedDays),
              })}
            </span>
          )}
          {hasBookingSearch && (
            <span className="text-sm text-muted">{t("clients.bookings.active")}</span>
          )}
          <Button
            variant="ghost"
            onClick={() => {
              setText("");
              onSearchChange(withoutFilters(search));
            }}
          >
            {t("segments.clear")}
          </Button>
        </div>
      )}
      {tab === "list" && bookingsOpen && (
        <BookingSearch
          key={filterKey}
          search={search}
          onApply={(next) => onSearchChange({ ...next, page: 1 })}
        />
      )}
      {tab === "chain" && inChain ? (
        <ChainClientFinder
          key={search.q ?? ""}
          initial={search.q ?? ""}
          canImport={canImport}
          onImported={onOpenClient}
        />
      ) : tab === "groups" ? (
        <div className="space-y-6">
          <section aria-label={t("segments.title")} className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <h2 className="text-lg font-semibold">{t("segments.title")}</h2>
              <TextField
                label={t("segments.lapsedDays")}
                type="number"
                min={1}
                max={3650}
                value={lapsedDraft}
                onChange={(e) => setLapsedDraft(e.target.value)}
                className="w-40"
              />
            </div>
            {segments.isError ? (
              <ErrorState error={segments.error} onRetry={() => void segments.refetch()} />
            ) : segments.isPending ? (
              <p role="status" className="p-4 text-muted">
                {t("admin.loading")}
              </p>
            ) : (
              <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {segments.data.segments.map(({ segment, count }) => (
                  <li key={segment}>
                    <button
                      type="button"
                      className="w-full rounded-xl border border-line bg-surface p-5 text-left hover:bg-sunken"
                      onClick={() => {
                        setText("");
                        onSearchChange({
                          ...withoutFilters(search),
                          segment,
                          ...(segment === "lapsed" && lapsedDays !== CLIENT_LAPSED_DAYS_DEFAULT
                            ? { lapsedDays }
                            : {}),
                        });
                        setTab("list");
                      }}
                    >
                      <strong className="break-words">
                        {segmentLabel(t, segment, segments.data.lapsedDays)}
                      </strong>
                      <span className="mt-1 block text-sm text-muted">
                        {t(`segments.${segment}.help`)}
                      </span>
                      <span className="mt-2 block text-sm font-semibold">
                        {t("segments.count", { count, formatted: formatNumber(count, locale) })}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label={t("segments.tags")} className="space-y-3">
            <h2 className="text-lg font-semibold">{t("segments.tags")}</h2>
            {groups.isError ? (
              <ErrorState error={groups.error} onRetry={() => void groups.refetch()} />
            ) : groups.isPending ? (
              <p role="status" className="p-4 text-muted">
                {t("admin.loading")}
              </p>
            ) : (
              <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {groups.data.groups.map((group) => (
                  <li key={group.name}>
                    <button
                      type="button"
                      className="w-full rounded-xl border border-line bg-surface p-5 text-left hover:bg-sunken"
                      onClick={() => {
                        const { q: _q, ...rest } = search;
                        setText("");
                        onSearchChange({ ...rest, group: group.name, page: 1 });
                        setTab("list");
                      }}
                    >
                      <strong className="break-words">{group.name}</strong>
                      <span className="mt-2 block text-sm font-semibold">
                        {t("segments.count", {
                          count: group.count,
                          formatted: formatNumber(group.count, locale),
                        })}
                      </span>
                    </button>
                  </li>
                ))}
                {!groups.data.groups.length && (
                  <li className="p-4 text-muted">{t("pos.noGroups")}</li>
                )}
              </ul>
            )}
          </section>
        </div>
      ) : query.isError ? (
        <div className="space-y-3">
          {toolbar}
          <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        </div>
      ) : (
        <>
          <DataTable
            label={t("clients.table")}
            compactCards
            columns={columns}
            data={rows}
            getRowId={(c) => c.id}
            total={data?.total ?? 0}
            page={search.page}
            pageSize={20}
            loading={query.isPending}
            sorting={[{ id: search.sort, desc: search.order === "desc" }]}
            onSortingChange={(sorting) => {
              const next = sortingToSearch(sorting);
              onSearchChange({ ...search, ...next });
            }}
            onPageChange={(page) => onSearchChange({ ...search, page })}
            onRowOpen={(row) => onOpenClient(row.id)}
            toolbar={toolbar}
            empty={
              hasSearch ? (
                <EmptyState
                  title={t("clients.noMatch.title", { query: search.q ?? "" })}
                  description={t("clients.noMatch.body")}
                  icon={<UserIcon width={24} height={24} />}
                >
                  <Button
                    variant="secondary"
                    onClick={() => {
                      const { q: _q, ...rest } = search;
                      setText("");
                      onSearchChange({ ...rest, page: 1 });
                    }}
                  >
                    {t("clients.noMatch.clear")}
                  </Button>
                  {inChain && (
                    <Button variant="ghost" onClick={() => setTab("chain")}>
                      {t("chain.clients.lookOther")}
                    </Button>
                  )}
                </EmptyState>
              ) : (
                <EmptyState
                  title={t("clients.empty.title")}
                  description={t("clients.empty.body")}
                  icon={<UserIcon width={24} height={24} />}
                >
                  {emptyActions}
                </EmptyState>
              )
            }
          />
          {tab === "list" && onComposeCampaign && selectedCount > 0 && (
            <section
              aria-label={t("clients.selection", { count: selectedCount })}
              className="clients-bulk-bar"
            >
              <span className="text-sm font-semibold">
                {t("clients.selection", { count: selectedCount })}
              </span>
              {selection.kind === "rows" && (data?.total ?? 0) > selectedCount && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    setSelection({
                      kind: "filter",
                      count: Math.min(data?.total ?? 0, CLIENT_SELECTION_MAX),
                    })
                  }
                >
                  {t("clients.selectMatching", { count: data?.total ?? 0 })}
                </Button>
              )}
              <Button
                variant="ghost"
                onClick={() => setSelection({ kind: "rows", ids: new Set() })}
              >
                {t("clients.clearSelection")}
              </Button>
              <Button
                loading={compose.isPending}
                disabled={compose.isPending}
                onClick={() => compose.mutate()}
              >
                {t("clients.message", { count: selectedCount })}
              </Button>
              {selection.kind === "filter" && (data?.total ?? 0) > CLIENT_SELECTION_MAX && (
                <p className="text-sm text-muted">
                  {t("clients.selectionCapped", { count: CLIENT_SELECTION_MAX })}
                </p>
              )}
              {compose.isError && (
                <p role="alert" className="text-sm text-danger-fg">
                  {t("clients.messageFailed")}
                </p>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}

/** "Buscar por reservas": local dates, service, professional and appointment status. */
function BookingSearch({
  search,
  onApply,
}: {
  search: ClientsSearch;
  onApply: (search: ClientsSearch) => void;
}) {
  const { t } = useI18n();
  const services = useQuery(adminServicesQuery);
  const staff = useQuery(adminStaffQuery);
  const [draft, setDraft] = useState({
    bookedFrom: search.bookedFrom ?? "",
    bookedTo: search.bookedTo ?? "",
    serviceId: search.serviceId ?? "",
    staffId: search.staffId ?? "",
    appointmentStatus: search.appointmentStatus ?? "",
  });
  const invalidRange = Boolean(
    draft.bookedFrom && draft.bookedTo && draft.bookedFrom > draft.bookedTo,
  );
  const clean = (): ClientsSearch => {
    const {
      bookedFrom: _f,
      bookedTo: _t,
      serviceId: _s,
      staffId: _p,
      appointmentStatus: _a,
      ...rest
    } = search;
    return rest;
  };
  return (
    <form
      aria-label={t("clients.bookings.title")}
      className="mb-4 grid gap-3 rounded-xl border border-line bg-surface p-4 sm:grid-cols-2 lg:grid-cols-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalidRange) return;
        const status = appointmentStatusSchema.safeParse(draft.appointmentStatus);
        onApply({
          ...clean(),
          ...(draft.bookedFrom ? { bookedFrom: draft.bookedFrom } : {}),
          ...(draft.bookedTo ? { bookedTo: draft.bookedTo } : {}),
          ...(draft.serviceId ? { serviceId: draft.serviceId } : {}),
          ...(draft.staffId ? { staffId: draft.staffId } : {}),
          ...(status.success ? { appointmentStatus: status.data } : {}),
        });
      }}
    >
      <TextField
        label={t("clients.bookings.from")}
        type="date"
        value={draft.bookedFrom}
        onChange={(e) => setDraft({ ...draft, bookedFrom: e.target.value })}
      />
      <TextField
        label={t("clients.bookings.to")}
        type="date"
        value={draft.bookedTo}
        min={draft.bookedFrom || undefined}
        onChange={(e) => setDraft({ ...draft, bookedTo: e.target.value })}
        error={invalidRange ? t("pos.invalidField") : undefined}
      />
      <SelectField
        label={t("clients.bookings.service")}
        value={draft.serviceId}
        options={[
          { value: "", label: t("clients.bookings.any") },
          ...(services.data ?? []).map((s) => ({ value: s.id, label: s.name })),
        ]}
        onChange={(serviceId) => setDraft({ ...draft, serviceId })}
      />
      <SelectField
        label={t("clients.bookings.staff")}
        value={draft.staffId}
        options={[
          { value: "", label: t("clients.bookings.any") },
          ...(staff.data ?? []).map((s) => ({ value: s.id, label: s.displayName })),
        ]}
        onChange={(staffId) => setDraft({ ...draft, staffId })}
      />
      <SelectField
        label={t("clients.bookings.status")}
        value={draft.appointmentStatus}
        options={[
          { value: "", label: t("clients.bookings.anyActive") },
          ...appointmentStatusSchema.options.map((value) => ({
            value,
            label: t(`status.${value}`),
          })),
        ]}
        onChange={(appointmentStatus) =>
          setDraft({
            ...draft,
            appointmentStatus: appointmentStatus as typeof draft.appointmentStatus,
          })
        }
      />
      <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-5">
        <Button type="submit" disabled={invalidRange}>
          {t("clients.bookings.apply")}
        </Button>
        <Button variant="ghost" onClick={() => onApply({ ...clean(), page: 1 })}>
          {t("clients.bookings.clear")}
        </Button>
      </div>
    </form>
  );
}
