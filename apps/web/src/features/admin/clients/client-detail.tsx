import { ApiError } from "@sob/api-client";
import {
  clientEmailChangeSchema,
  LIMITS,
  permissionsFor,
  phoneSchema,
  type StaffAccessPreset,
  type UpdateClientRequest,
  type UserRole,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { ChevronLeftIcon } from "~/components/ui/icons";
import { TextAreaField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { FamilyManager } from "~/features/family/family";
import { IntakeRecord } from "~/features/intake/record";
import { MarketingConsent } from "~/features/marketing/consent";
import { useI18n } from "~/i18n/react";
import { adminStaffQuery, clientDetailQuery } from "~/lib/admin-queries";
import { api } from "~/lib/api/instance";
import {
  formatDateLong,
  formatMoney,
  formatNumber,
  formatPhone,
  formatTime,
  initials,
  localDateOf,
} from "~/lib/format";
import { cancellationReasonKey } from "../calendar/filters";
import { StatusBadge } from "../calendar/status-badge";
import { CheckoutPanel } from "../commerce/checkout-panel";
import { LoyaltyView } from "../commerce/loyalty-view";
import { Transactions } from "../commerce/transactions";
import { describeProblem } from "../problems";
import { UnsavedGuard } from "../unsaved-guard";
import { useNow } from "../use-now";
import { ClientCare } from "./care/client-care";
import { ChainClientPanel } from "./chain-clients";
import { ClientControlsEditor } from "./client-controls";
import { ClientGiftCards, ClientPassesAndProducts } from "./client-holdings";
import { ClientMerge } from "./client-merge";
import { ClientPhotos } from "./client-photos";
import { ContactDetailFields, contactDraft, parseContactDraft } from "./contact-details";

/** Appointments listed before "Show all": years of history stay one screen long. */
const APPOINTMENTS_SHOWN = 10;

export function ClientDetail({
  clientId,
  role,
  onDeleted,
  now: fixedNow,
  accessPreset,
  initialTab = "appointments",
}: {
  clientId: string;
  role: UserRole;
  onDeleted: () => void;
  now?: Date;
  accessPreset?: StaffAccessPreset | null;
  initialTab?: "appointments" | "profile";
}) {
  const { t, locale, timeZone } = useI18n();
  const toast = useToast();
  const permissions = permissionsFor(role, accessPreset);
  const [tab, setTab] = useState<string>(initialTab);
  const [allUpcoming, setAllUpcoming] = useState(false);
  const [allPast, setAllPast] = useState(false);
  const [visited, setVisited] = useState(() => new Set<string>([initialTab]));
  const [receipt, setReceipt] = useState<string | null>(null);
  const selectTab = (value: string) => {
    setTab(value);
    setVisited((current) => new Set([...current, value]));
  };
  const queryClient = useQueryClient();
  const ticking = useNow(60_000);
  const now = fixedNow ?? ticking;
  const query = useQuery(clientDetailQuery(clientId));
  const lifetime = useQuery({
    queryKey: ["admin", "client", clientId, "lifetime"],
    queryFn: () => api().admin.clients.lifetime(clientId),
  });
  const staff = useQuery(adminStaffQuery);
  const [form, setForm] = useState({ name: "", phone: "", notes: "" });
  const [emailDraft, setEmailDraft] = useState<{
    clientId: string;
    value: string;
    expectedUpdatedAt: string;
  } | null>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [metaDraft, setMetaDraft] = useState(() => contactDraft());
  const [metaBase, setMetaBase] = useState(() => ({ id: "", version: 1, draft: contactDraft() }));
  const detailsDirty = JSON.stringify(metaDraft) !== JSON.stringify(metaBase.draft);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [controlsDirty, setControlsDirty] = useState(false);
  const [photosDirty, setPhotosDirty] = useState(false);
  const [intakeDirty, setIntakeDirty] = useState(false);
  const [privacyDirty, setPrivacyDirty] = useState(false);
  const [careDirty, setCareDirty] = useState(false);
  const [mergeDirty, setMergeDirty] = useState(false);

  const client = query.data?.client;
  const reviewedEmail = emailDraft?.clientId === clientId ? emailDraft : null;
  const emailValue = reviewedEmail?.value ?? client?.email ?? "";
  const emailDirty = Boolean(reviewedEmail && emailValue.trim() !== (client?.email ?? ""));
  const staleEmail =
    emailDirty && (!client?.emailEditable || reviewedEmail?.expectedUpdatedAt !== client.updatedAt);
  const previousContact = useRef<{ id: string; name: string; phone: string; notes: string } | null>(
    null,
  );
  useEffect(() => {
    if (!client) return;
    const next = {
      id: client.id,
      name: client.name,
      phone: client.phone ?? "",
      notes: client.notes ?? "",
    };
    const previous = previousContact.current;
    if (!previous || previous.id !== client.id)
      setForm({ name: next.name, phone: next.phone, notes: next.notes });
    else
      setForm((current) => ({
        name: current.name === previous.name ? next.name : current.name,
        phone: current.phone === previous.phone ? next.phone : current.phone,
        notes: current.notes === previous.notes ? next.notes : current.notes,
      }));
    previousContact.current = next;
  }, [client]);
  useEffect(() => {
    if (
      client &&
      (metaBase.id !== client.id ||
        (!detailsDirty && (client.detailsVersion ?? 1) > metaBase.version))
    ) {
      const draft = contactDraft(client.contactDetails);
      setMetaDraft(draft);
      setMetaBase({ id: client.id, version: client.detailsVersion ?? 1, draft });
    }
  }, [client, detailsDirty, metaBase.id, metaBase.version]);
  const staleDetails = Boolean(client) && (client?.detailsVersion ?? 1) > metaBase.version;
  const dirty =
    Boolean(client) &&
    (detailsDirty ||
      emailDirty ||
      form.name !== (client?.name ?? "") ||
      form.phone !== (client?.phone ?? "") ||
      form.notes !== (client?.notes ?? ""));

  const save = useMutation({
    mutationFn: (changes: UpdateClientRequest) => api().admin.clients.update(clientId, changes),
    onSuccess: (saved, changes) => {
      const draft = contactDraft(saved.contactDetails);
      setMetaDraft(draft);
      setMetaBase({ id: saved.id, version: saved.detailsVersion ?? 1, draft });
      if (changes.emailChange) {
        queryClient.setQueryData(clientDetailQuery(saved.id).queryKey, (current) =>
          current ? { ...current, client: saved } : current,
        );
        setEmailDraft((current) => (current?.clientId === saved.id ? null : current));
        void queryClient.invalidateQueries({ queryKey: ["marketing-consent", "admin", saved.id] });
      }
      toast.success(t("clients.detail.saved"));
      void queryClient.invalidateQueries({ queryKey: ["admin", "client", clientId] });
      void queryClient.invalidateQueries({ queryKey: ["admin", "clients"] });
    },
    onError: (error, changes) => {
      if (changes.emailChange && error instanceof ApiError && error.code === "version_conflict") {
        void queryClient.invalidateQueries({ queryKey: clientDetailQuery(clientId).queryKey });
      }
      toast.error(`${t("clients.detail.saveFailed")}. ${t(describeProblem(error).messageKey)}`);
    },
  });

  const remove = useMutation({
    mutationFn: () => api().admin.clients.remove(clientId),
    onSuccess: () => {
      setConfirmDelete(false);
      toast.success(t("clients.delete.done"));
      void queryClient.invalidateQueries({ queryKey: ["admin", "clients"] });
      onDeleted();
    },
    onError: (error) => {
      setConfirmDelete(false);
      if (error instanceof ApiError && error.code === "has_future_appointments") {
        setBlocked(true);
        return;
      }
      toast.error(t(describeProblem(error).messageKey));
    },
  });

  if (query.isPending) return <Skeleton className="h-96" />;
  if (query.isError || !client)
    return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;

  const staffName = (id: string) => staff.data?.find((s) => s.id === id)?.displayName ?? "";
  const appointments = query.data?.appointments ?? [];
  const identity = query.data?.identity;
  const isAlias = Boolean(identity && identity.rootId !== clientId);
  const upcoming = appointments
    .filter((a) => a.status === "booked" && Date.parse(a.endsAt) > now.getTime())
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const past = appointments.filter((a) => !upcoming.includes(a));

  function submit() {
    if (!client) return;
    const next: UpdateClientRequest = {};
    const found: typeof errors = {};
    if (form.name !== client.name) {
      if (form.name.trim() === "") found.name = t("clients.error.name");
      else next.name = form.name.trim();
    }
    if (form.phone !== (client.phone ?? "")) {
      if (form.phone.trim() === "") next.phone = null;
      else if (!phoneSchema.safeParse(form.phone).success) found.phone = t("clients.error.phone");
      else next.phone = form.phone.trim();
    }
    if (emailDirty && reviewedEmail && client.emailEditable && !staleEmail) {
      const parsed = clientEmailChangeSchema.safeParse({
        email: emailValue.trim() || null,
        expectedUpdatedAt: reviewedEmail.expectedUpdatedAt,
      });
      if (parsed.success && !emailInput.current?.validity.typeMismatch)
        next.emailChange = parsed.data;
      else {
        found.email = t("clients.detail.emailInvalid");
        if (!found.name && !found.phone) emailInput.current?.focus();
      }
    }
    if (form.notes !== (client.notes ?? ""))
      next.notes = form.notes.trim() === "" ? null : form.notes;
    if (detailsDirty) {
      const parsed = parseContactDraft(metaDraft);
      if (!parsed.success) {
        for (const issue of parsed.error.issues)
          found[String(issue.path[0])] = t("pos.invalidField");
      } else {
        next.contactDetails = parsed.data;
        next.detailsVersion = metaBase.version;
      }
    }
    setErrors(found);
    if (
      !staleDetails &&
      !staleEmail &&
      Object.keys(found).length === 0 &&
      Object.keys(next).length > 0
    )
      save.mutate(next);
  }

  const renderAppointments = (list: typeof appointments, rebook = false) => (
    <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface">
      {list.map((a) => (
        <li key={a.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="font-medium">{a.services.map((s) => s.name).join(", ")}</p>
            <p className="text-sm text-muted">
              {formatDateLong(localDateOf(a.startsAt, timeZone), locale)},{" "}
              {formatTime(a.startsAt, timeZone, locale)} ·{" "}
              {t("clients.detail.with", { staff: staffName(a.staffId) })}
            </p>
            {a.cancellation?.reason && (
              <p className="text-sm text-muted">
                {t("calendar.cancellation.reason", {
                  reason: t(cancellationReasonKey(a.cancellation.reason)),
                })}
              </p>
            )}
          </div>
          <StatusBadge status={a.status} />
          {rebook && permissions.editCalendar && (
            <Link
              to="/admin/calendar"
              search={{ rebook: a.id }}
              aria-label={t("clients.detail.rebookLabel", {
                services: a.services.map((s) => s.name).join(", "),
              })}
              className="inline-flex min-h-11 items-center rounded-md px-2 text-sm font-medium text-accent-text hover:underline"
            >
              {t("clients.detail.rebook")}
            </Link>
          )}
        </li>
      ))}
    </ul>
  );

  return (
    <div className="min-w-0 space-y-8">
      <UnsavedGuard
        dirty={
          dirty ||
          detailsDirty ||
          controlsDirty ||
          photosDirty ||
          intakeDirty ||
          privacyDirty ||
          careDirty ||
          mergeDirty
        }
      />
      <div>
        <Link
          to="/admin/clients"
          search={{ page: 1, sort: "name", order: "asc" }}
          className="-ml-2 inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-sm font-medium text-accent-text hover:underline"
        >
          <ChevronLeftIcon width={18} height={18} />
          {t("clients.detail.back")}
        </Link>
        <div className="client-header mt-2">
          <span className="client-avatar" aria-hidden="true">
            {initials(client.name) || "•"}
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="break-words font-display text-2xl font-semibold [overflow-wrap:anywhere]">
              {client.name}
            </h2>
            <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-muted">
              {client.phone && (
                <a
                  className="text-fg hover:underline"
                  href={`tel:${client.phone.replace(/[^\d+]/g, "")}`}
                >
                  {formatPhone(client.phone)}
                </a>
              )}
              {client.email && (
                <a className="break-all text-fg hover:underline" href={`mailto:${client.email}`}>
                  {client.email}
                </a>
              )}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {(client.tags ?? []).map((tag) => (
                <span
                  key={tag}
                  className="rounded-full bg-sunken px-2.5 py-0.5 text-xs font-medium"
                >
                  {tag}
                </span>
              ))}
              {permissions.editClients && !isAlias && (
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center rounded-md px-2 text-xs font-medium text-accent-text hover:underline"
                  onClick={() => selectTab("profile")}
                >
                  {t(
                    (client.tags ?? []).length
                      ? "clients.detail.editTags"
                      : "clients.detail.addTags",
                  )}
                </button>
              )}
            </div>
          </div>
          {role === "owner" && (
            <div className="relative">
              <Button
                variant="secondary"
                aria-expanded={moreOpen}
                aria-haspopup="true"
                onClick={() => setMoreOpen((open) => !open)}
              >
                {t("clients.detail.more")}
              </Button>
              {moreOpen && (
                <div className="absolute right-0 z-20 mt-1 min-w-48 rounded-lg border border-line bg-surface p-1 shadow-lg">
                  <Button
                    variant="ghost"
                    className="w-full justify-start text-danger-fg"
                    disabled={isAlias || mergeDirty}
                    onClick={() => {
                      setMoreOpen(false);
                      setConfirmDelete(true);
                    }}
                  >
                    {t("clients.delete")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        <ClientQuickActions clientId={client.id} phone={client.phone} />
      </div>

      {isAlias && identity && (
        <div
          role="status"
          className="max-w-xl space-y-2 rounded-xl border border-line bg-surface p-4"
        >
          <p>{t("merge.alias")}</p>
          <Link
            to="/admin/clients/$id"
            params={{ id: identity.rootId }}
            className="inline-flex min-h-11 items-center text-accent-text underline"
          >
            {t("merge.openSurvivor")}
          </Link>
        </div>
      )}
      <dl className="client-summary">
        {lifetime.data && (
          <div>
            <dt>{t("clientDetail.visits")}</dt>
            <dd>{formatNumber(lifetime.data.visits, locale)}</dd>
          </div>
        )}
        {lifetime.data && lifetime.data.netCents !== null && (
          <div title={t("clientDetail.revenueHelp")}>
            <dt>{t("clients.metric.spent")}</dt>
            <dd>{formatMoney(lifetime.data.netCents, "EUR", locale)}</dd>
          </div>
        )}
        <div>
          <dt>{t("clients.metric.appointments")}</dt>
          <dd>{formatNumber(appointments.length, locale)}</dd>
        </div>
        <div>
          <dt>{t("clients.metric.noShows")}</dt>
          <dd>
            {formatNumber(appointments.filter((row) => row.status === "no_show").length, locale)}
          </dd>
        </div>
        <div>
          <dt>{t("clients.metric.cancellations")}</dt>
          <dd>
            {formatNumber(appointments.filter((row) => row.status === "cancelled").length, locale)}
          </dd>
        </div>
        <div>
          <dt>{t("clients.col.lastVisit")}</dt>
          <dd className="text-sm!">
            {client.lastVisitAt
              ? formatDateLong(localDateOf(client.lastVisitAt, timeZone), locale)
              : t("clients.never")}
          </dd>
        </div>
      </dl>
      <nav className="commerce-section-nav client-tabs" aria-label={client.name}>
        {[
          { value: "appointments", label: t("clients.metric.appointments") },
          { value: "care", label: t("care.tab") },
          { value: "profile", label: t("pos.profile") },
          { value: "photos", label: t("clientPhotos.title") },
          { value: "documents", label: t("pos.documents") },
          { value: "privacy", label: t("marketing.consentTitle") },
          ...(permissions.commerce
            ? [
                { value: "payments", label: t("pos.payments") },
                { value: "giftCards", label: t("clientHoldings.giftCards") },
                { value: "holdings", label: t("clientHoldings.tab") },
                { value: "loyalty", label: t("loyalty.title") },
              ]
            : []),
        ].map((item) => (
          <button
            type="button"
            key={item.value}
            aria-pressed={tab === item.value}
            onClick={() => selectTab(item.value)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      <div hidden={tab !== "profile"}>
        <fieldset disabled={isAlias || mergeDirty} className="min-w-0 space-y-8">
          <form
            noValidate
            className="max-w-xl space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
            aria-label={t("clients.detail.contact")}
          >
            <TextField
              label={t("clients.detail.name")}
              value={form.name}
              onChange={(e) => {
                setForm({ ...form, name: e.target.value });
                setMetaDraft((current) => ({ ...current, firstName: "", lastName: "" }));
                setErrors(({ name: _cleared, ...rest }) => rest);
              }}
              error={errors.name}
            />
            <TextField
              label={t("clients.detail.phone")}
              type="tel"
              value={form.phone}
              onChange={(e) => {
                setForm({ ...form, phone: e.target.value });
                setErrors(({ phone: _cleared, ...rest }) => rest);
              }}
              error={errors.phone}
            />
            {client.emailEditable ? (
              <TextField
                ref={emailInput}
                label={t("clients.detail.contactEmail")}
                hint={t("clients.detail.contactEmailHelp")}
                type="email"
                name="contact-email"
                autoComplete="off"
                maxLength={LIMITS.email}
                value={emailValue}
                readOnly={save.isPending}
                error={errors.email}
                onChange={(event) => {
                  const value = event.target.value;
                  setEmailDraft(
                    value === (client.email ?? "")
                      ? null
                      : {
                          clientId,
                          value,
                          expectedUpdatedAt: reviewedEmail?.expectedUpdatedAt ?? client.updatedAt,
                        },
                  );
                  setErrors(({ email: _cleared, ...rest }) => rest);
                }}
              />
            ) : (
              <TextField label={t("clients.detail.email")} value={client.email ?? ""} readOnly />
            )}
            {staleEmail && (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm text-danger-fg" role="status">
                  {t("clients.detail.emailStale")}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setEmailDraft(null);
                    setErrors(({ email: _cleared, ...rest }) => rest);
                  }}
                >
                  {t("clients.detail.useCurrentEmail")}
                </Button>
              </div>
            )}
            <TextAreaField
              label={t("clients.detail.notes")}
              hint={t("clients.detail.notes.hint")}
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              rows={5}
            />
            <fieldset
              className="grid gap-4 rounded-xl border border-line bg-surface p-4 sm:grid-cols-2"
              disabled={save.isPending}
            >
              <legend className="px-1 text-sm font-semibold">{t("pos.additionalInfo")}</legend>
              <ContactDetailFields
                includeNames={false}
                value={metaDraft}
                errors={errors}
                onChange={(key, value) => {
                  const draft = { ...metaDraft, [key]: value };
                  setMetaDraft(draft);
                  if (key === "firstName" || key === "lastName")
                    setForm((current) => ({
                      ...current,
                      name: [draft.firstName.trim(), draft.lastName.trim()]
                        .filter(Boolean)
                        .join(" "),
                    }));
                  setErrors({ ...errors, [key]: "" });
                  save.reset();
                }}
              />
            </fieldset>
            {staleDetails && (
              <div className="space-y-3">
                <p role="alert" className="text-sm text-warning-fg">
                  {t("pos.profileChanged")}
                </p>
                <Button
                  variant="secondary"
                  onClick={() => {
                    const draft = contactDraft(client.contactDetails);
                    setMetaDraft(draft);
                    setMetaBase({ id: client.id, version: client.detailsVersion ?? 1, draft });
                  }}
                >
                  {t("admin.refresh")}
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={!dirty || staleDetails || staleEmail}
                loading={save.isPending}
              >
                {t("admin.save")}
              </Button>
              {dirty && <span className="text-sm text-warning-fg">{t("admin.unsaved.badge")}</span>}
            </div>
          </form>

          <ClientControlsEditor clientId={clientId} onDirtyChange={setControlsDirty} />
        </fieldset>

        {permissions.clients && (
          <div className="max-w-xl">
            <FamilyManager scope={{ clientId }} editable={permissions.editClients} />
          </div>
        )}
        {permissions.clients && !isAlias && (
          <ChainClientPanel phone={client.phone} email={client.email} />
        )}

        {identity && (
          <details className="max-w-xl rounded-xl border border-line bg-surface p-4">
            <summary className="min-h-11 cursor-pointer font-semibold">
              {t("merge.originals")}
            </summary>
            <ul className="mt-3 space-y-4">
              {identity.profiles.map((profile) => (
                <li
                  key={profile.id}
                  className="min-w-0 space-y-1 break-words [overflow-wrap:anywhere]"
                >
                  <p className="font-medium">{profile.name}</p>
                  <p className="text-sm">{profile.email}</p>
                  <p className="text-sm">{profile.phone}</p>
                  {profile.notes && (
                    <p className="whitespace-pre-wrap text-sm text-muted">{profile.notes}</p>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
        {role === "owner" && (
          <ClientMerge
            clientId={clientId}
            clientName={client.name}
            disabled={
              isAlias ||
              dirty ||
              detailsDirty ||
              controlsDirty ||
              photosDirty ||
              intakeDirty ||
              careDirty ||
              privacyDirty
            }
            onDirtyChange={setMergeDirty}
          />
        )}
      </div>
      {visited.has("care") && (
        <fieldset hidden={tab !== "care"} disabled={isAlias || mergeDirty} className="min-w-0">
          <ClientCare
            clientId={clientId}
            appointments={appointments}
            timeZone={timeZone}
            today={localDateOf(now.toISOString(), timeZone)}
            onDirtyChange={setCareDirty}
          />
        </fieldset>
      )}
      {visited.has("photos") && (
        <fieldset hidden={tab !== "photos"} disabled={isAlias || mergeDirty}>
          <ClientPhotos clientId={clientId} onDirtyChange={setPhotosDirty} />
        </fieldset>
      )}
      {visited.has("documents") && (
        <fieldset hidden={tab !== "documents"} disabled={isAlias || mergeDirty}>
          <IntakeRecord clientId={clientId} onDirtyChange={setIntakeDirty} />
        </fieldset>
      )}
      {visited.has("privacy") && (
        <fieldset hidden={tab !== "privacy"} disabled={isAlias || mergeDirty}>
          <MarketingConsent
            clientId={clientId}
            editable={permissions.deleteClients && !isAlias}
            onDirtyChange={setPrivacyDirty}
          />
        </fieldset>
      )}
      {visited.has("payments") && permissions.commerce && (
        <div hidden={tab !== "payments"}>
          {permissions.financialReports && (
            <Link
              to="/admin/reports"
              search={{ preset: "last30", client: clientId }}
              className="inline-flex min-h-11 items-center text-sm font-medium text-accent-text hover:underline"
            >
              {t("accounting.clientSales")}
            </Link>
          )}
          <Transactions clientId={clientId} onOpen={setReceipt} />
        </div>
      )}
      {visited.has("loyalty") && permissions.commerce && (
        <div hidden={tab !== "loyalty"}>
          <LoyaltyView mode="admin" role={role} accessPreset={accessPreset} clientId={clientId} />
        </div>
      )}
      {visited.has("giftCards") && permissions.commerce && (
        <div hidden={tab !== "giftCards"}>
          <ClientGiftCards clientId={clientId} />
        </div>
      )}
      {visited.has("holdings") && permissions.commerce && (
        <div hidden={tab !== "holdings"}>
          <ClientPassesAndProducts clientId={clientId} role={role} accessPreset={accessPreset} />
        </div>
      )}
      <Sheet
        title={t("commerce.receipt")}
        open={Boolean(receipt)}
        onOpenChange={(next) => {
          if (!next) setReceipt(null);
        }}
        size="lg"
      >
        {receipt && <CheckoutPanel id={receipt} mode="admin" role={role} />}
      </Sheet>
      <div hidden={tab !== "appointments"} className="space-y-6">
        <section aria-labelledby="client-upcoming" className="space-y-3">
          <h3 id="client-upcoming" className="text-heading">
            {t("clients.detail.upcoming")}
          </h3>
          {upcoming.length > 0 ? (
            <>
              {renderAppointments(allUpcoming ? upcoming : upcoming.slice(0, APPOINTMENTS_SHOWN))}
              {!allUpcoming && upcoming.length > APPOINTMENTS_SHOWN && (
                <Button variant="ghost" onClick={() => setAllUpcoming(true)}>
                  {t("clients.detail.showAll", { count: upcoming.length })}
                </Button>
              )}
            </>
          ) : (
            <p className="text-muted">{t("clients.detail.history.empty")}</p>
          )}
        </section>
        <section aria-labelledby="client-past" className="space-y-3">
          <h3 id="client-past" className="text-heading">
            {t("clients.detail.past")}
          </h3>
          {past.length > 0 ? (
            <>
              {renderAppointments(allPast ? past : past.slice(0, APPOINTMENTS_SHOWN), true)}
              {!allPast && past.length > APPOINTMENTS_SHOWN && (
                <Button variant="ghost" onClick={() => setAllPast(true)}>
                  {t("clients.detail.showAll", { count: past.length })}
                </Button>
              )}
            </>
          ) : (
            <p className="text-muted">{t("clients.detail.history.empty")}</p>
          )}
        </section>
      </div>
      {blocked && (
        <div
          role="alert"
          className="rounded-xl border border-danger-fg/40 bg-danger-soft p-4 text-danger-fg"
        >
          <p className="font-medium">{t("clients.delete.blocked.title")}</p>
          <p className="mt-1 text-sm">{t("clients.delete.blocked.body")}</p>
          <ul className="mt-2 list-disc pl-5 text-sm">
            {upcoming.map((a) => (
              <li key={a.id}>
                {formatDateLong(localDateOf(a.startsAt, timeZone), locale)},{" "}
                {formatTime(a.startsAt, timeZone, locale)} ·{" "}
                {a.services.map((s) => s.name).join(", ")}
              </li>
            ))}
          </ul>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        destructive
        pending={remove.isPending}
        title={t("clients.delete.title", { name: client.name })}
        description={t("clients.delete.body")}
        confirmLabel={t("clients.delete.confirm")}
        cancelLabel={t("admin.cancel")}
        onConfirm={() => remove.mutate()}
      />
    </div>
  );
}

/** Phone digits for tel: and wa.me links, or null when the number is unusable. */
export function dialable(phone: string | null | undefined) {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 6 ? digits : null;
}

/** "Nueva cita" (calendar with the client chosen), call and WhatsApp. */
function ClientQuickActions({ clientId, phone }: { clientId: string; phone: string | null }) {
  const { t } = useI18n();
  const digits = dialable(phone);
  const international = phone?.trim().startsWith("+") ?? false;
  const link =
    "inline-flex min-h-11 items-center rounded-lg border border-line bg-surface px-4 text-sm font-medium hover:bg-sunken";
  return (
    <div className="mt-3 flex flex-wrap gap-2">
      <Link
        to="/admin/calendar"
        search={{ client: clientId }}
        className="inline-flex min-h-11 items-center rounded-lg bg-accent px-4 text-sm font-semibold text-accent-fg hover:opacity-90"
      >
        {t("clientDetail.newAppointment")}
      </Link>
      {digits && (
        <a className={link} href={`tel:${international ? "+" : ""}${digits}`}>
          {t("clientDetail.call")}
        </a>
      )}
      {digits && (
        <a className={link} href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer">
          {t("clientDetail.whatsapp")}
        </a>
      )}
    </div>
  );
}
