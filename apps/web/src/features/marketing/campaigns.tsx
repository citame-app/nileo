import { ApiError, NetworkError } from "@sob/api-client";
import {
  CAMPAIGN_ATTRIBUTION_DAYS_DEFAULT,
  CAMPAIGN_COMPARISON_MAX,
  CAMPAIGN_TEMPLATES,
  type Campaign,
  type CampaignAnnualRule,
  type CampaignDraft,
  type CampaignQueue,
  type CampaignSmsTestReview,
  type CampaignTestRequest,
  type ClientSegment,
  campaignDraftSchema,
  campaignEmailHasBookingLink,
  campaignEmailLayoutSchema,
  campaignEmailLayoutText,
  campaignStatusSchema,
  campaignTemplateDraft,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { MegaphoneIcon } from "~/components/ui/icons";
import { EmptyState, ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { segmentLabel } from "~/features/admin/clients/clients-view";
import { usePolicySubmission } from "~/features/admin/policy-submission";
import { UnsavedGuard } from "~/features/admin/unsaved-guard";
import { useDebounced } from "~/features/admin/use-debounced";
import type { TranslationKey, Translator } from "~/i18n";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney, formatNumber, localDateOf } from "~/lib/format";
import { zonedInstant } from "~/lib/zoned";
import {
  CampaignEmailEditor,
  CampaignEmailPreview,
  insertVariable,
  SavedCampaignEmailPreview,
  smsSegments,
  usePreviewText,
  VariableButtons,
} from "./campaign-email-editor";
import { InvitationContacts } from "./invitation-contacts";

function lostMarketingAccess(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

function MarketingAccessError({ error, onClose }: { error: ApiError; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()} title={t("marketing.campaigns")}>
      <ErrorState error={error} />
    </Sheet>
  );
}

export const campaignFields = (c: CampaignDraft): CampaignDraft => ({
  name: c.name,
  channel: c.channel,
  subject: c.subject,
  emailBody: c.emailBody,
  ...(c.emailLayout !== undefined && { emailLayout: c.emailLayout }),
  smsBody: c.smsBody,
  audience: c.audience,
  trigger: c.trigger,
  delayMinutes: c.delayMinutes,
  birthdayLeadDays: c.birthdayLeadDays,
  annualRule: c.annualRule ?? null,
  sendWindow: c.sendWindow ?? null,
});
function template(t: Translator, trigger: CampaignDraft["trigger"]): CampaignDraft {
  const subject = t(
    trigger === "first_visit"
      ? "marketing.firstSubject"
      : trigger === "inactive"
        ? "marketing.inactiveSubject"
        : trigger === "birthday"
          ? "marketing.birthdaySubject"
          : "marketing.customSubject",
  );
  const body = t(
    trigger === "first_visit"
      ? "marketing.firstBody"
      : trigger === "inactive"
        ? "marketing.inactiveBody"
        : trigger === "birthday"
          ? "marketing.birthdayBody"
          : "marketing.customBody",
  );
  return {
    name: t(trigger === "manual" ? "marketing.defaultName" : `marketing.${trigger}`),
    channel: "email",
    subject,
    emailBody: body,
    smsBody: body,
    audience: {
      tags: [],
      inactiveDays: trigger === "inactive" ? 60 : null,
      noFutureAppointments: trigger === "inactive",
    },
    trigger,
    delayMinutes: trigger === "first_visit" ? 120 : 0,
    birthdayLeadDays: 0,
    annualRule: null,
    sendWindow: null,
  };
}
const TRIGGERS = ["manual", "first_visit", "inactive", "birthday", "annual"] as const;
/** Basic starting points, listed first in the single template picker. */
const BASIC_TEMPLATES = ["manual", "first_visit", "inactive", "birthday"] as const;
const SEND_WINDOWS = ["morning", "afternoon", "evening"] as const;
const DEFAULT_ANNUAL_RULE: CampaignAnnualRule = { kind: "date", month: 12, day: 1 };

/** Group, tag, search and booking filters a draft received from the client list. */
function audienceFilterSummary(
  t: Translator,
  filter: NonNullable<CampaignDraft["audience"]["filter"]>,
) {
  const parts = [
    filter.segment &&
      (filter.segment === "lapsed"
        ? t("segments.lapsed", { days: filter.lapsedDays ?? 60 })
        : t(`segments.${filter.segment}`)),
    filter.tag,
    filter.search && `“${filter.search}”`,
    (filter.bookedFrom ||
      filter.bookedTo ||
      filter.serviceId ||
      filter.staffId ||
      filter.appointmentStatus) &&
      t("marketing.bookingSearch"),
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : t("segments.clear");
}
export function CampaignsView({
  viewerId,
  isOwner,
  openCampaignId,
}: {
  viewerId: string;
  isOwner: boolean;
  /** A draft created elsewhere (the client list) to open on arrival. */
  openCampaignId?: string;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const term = useDebounced(search, 250);
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<{
    initial: Campaign | null;
    copy?: CampaignDraft;
    contacts?: Campaign["selectedContacts"];
  } | null>(null);
  const [review, setReview] = useState<Campaign | null>(null);
  const [detail, setDetail] = useState<Campaign | null>(null);
  const [selected, setSelected] = useState<Pick<Campaign, "id" | "name">[]>([]);
  const [comparing, setComparing] = useState(false);
  const removeSelection = (id: string) =>
    setSelected((items) => items.filter((item) => item.id !== id));
  const [saved, setSaved] = useState(false);
  const queries = useQueryClient();
  const openDraft = useMutation({
    mutationFn: (id: string) => api().marketing.get(id, true),
    onSuccess: (campaign) => {
      if (campaign.status === "draft") setEditing({ initial: campaign });
      else setDetail(campaign);
    },
  });
  const opened = useRef(false);
  useEffect(() => {
    if (!openCampaignId || opened.current) return;
    opened.current = true;
    openDraft.mutate(openCampaignId);
  }, [openCampaignId, openDraft]);
  const query = useQuery({
    queryKey: ["marketing", "campaigns", viewerId, term, status, page],
    queryFn: () =>
      api().marketing.list({
        bookingInvitations: "1",
        emailLayout: "1",
        headerImages: "1",
        search: term,
        status: campaignStatusSchema.safeParse(status).success
          ? (status as Campaign["status"])
          : undefined,
        page,
      }),
    refetchInterval: 15000,
  });
  const refresh = () => void queries.invalidateQueries({ queryKey: ["marketing"] });
  if (lostMarketingAccess(query.error)) return <ErrorState error={query.error} />;
  return (
    <section aria-label={t("marketing.campaigns")} className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h2 className="text-heading">{t("marketing.campaigns")}</h2>
          <p className="mt-2 text-sm text-muted">{t("marketing.campaignHelp")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {query.data?.bookingInvitations && !query.isError && (
            <Button
              disabled={openDraft.isPending}
              variant="secondary"
              onClick={() => {
                setSaved(false);
                const draft = template(t, "manual");
                const body = t("marketing.invitationBody");
                setEditing({
                  initial: null,
                  copy: {
                    ...draft,
                    name: t("marketing.invite"),
                    subject: t("marketing.invitationSubject"),
                    emailBody: body,
                    smsBody: body,
                    audience: { ...draft.audience, selectedClientIds: [] },
                  },
                });
              }}
            >
              {t("marketing.invite")}
            </Button>
          )}
          <Button
            disabled={openDraft.isPending}
            onClick={() => {
              setSaved(false);
              setEditing({ initial: null });
            }}
          >
            {t("marketing.new")}
          </Button>
        </div>
      </div>
      {saved && (
        <p role="status" className="text-sm text-success-fg">
          {t("marketing.saved")}
        </p>
      )}
      {openDraft.isError && (
        <ErrorState error={openDraft.error} onRetry={() => openDraft.mutate(openDraft.variables)} />
      )}
      <div className="grid gap-3 sm:grid-cols-[1fr_15rem]">
        <TextField
          label={t("marketing.search")}
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <SelectField
          label={t("marketing.status")}
          value={status}
          options={[
            { value: "", label: t("marketing.allStatuses") },
            ...campaignStatusSchema.options.map((value) => ({
              value,
              label: t(`marketing.${value}`),
            })),
          ]}
          onChange={(v) => {
            setStatus(v);
            setPage(1);
          }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          disabled={selected.length < 2 || query.isError}
          onClick={() => setComparing(true)}
        >
          {t("marketing.compare")}
        </Button>
        <p className="text-sm text-muted">
          {t("marketing.comparisonSelection", {
            count: selected.length,
            max: CAMPAIGN_COMPARISON_MAX,
          })}
        </p>
        {selected.map((item) => (
          <Button
            key={item.id}
            variant="secondary"
            onClick={() => removeSelection(item.id)}
            aria-label={t("marketing.invitationRemove", { name: item.name })}
            className="max-w-full"
          >
            <span className="truncate">{item.name}</span> <span aria-hidden="true">×</span>
          </Button>
        ))}
      </div>
      {query.isPending ? (
        <Skeleton className="h-56" />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <>
          {!query.data.campaigns.length ? (
            term || status ? (
              <EmptyState title={t("marketing.noMatch")} />
            ) : (
              <EmptyState
                icon={<MegaphoneIcon width={24} height={24} />}
                title={t("marketing.empty")}
                description={t("marketing.emptyHelp")}
              >
                <Button
                  disabled={openDraft.isPending}
                  onClick={() => {
                    setSaved(false);
                    setEditing({ initial: null });
                  }}
                >
                  {t("marketing.createFirst")}
                </Button>
                {(["first_visit", "inactive", "birthday"] as const).map((trigger) => (
                  <Button
                    key={trigger}
                    variant="secondary"
                    disabled={openDraft.isPending}
                    onClick={() => {
                      setSaved(false);
                      setEditing({ initial: null, copy: template(t, trigger) });
                    }}
                  >
                    {t(`marketing.recommended.${trigger}`)}
                  </Button>
                ))}
              </EmptyState>
            )
          ) : (
            <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
              {query.data.campaigns.map((c) => (
                <li key={c.id} className="flex items-center pl-2">
                  <label className="grid size-11 shrink-0 cursor-pointer place-items-center">
                    <Checkbox
                      className="size-4 shrink-0"
                      aria-label={t("marketing.selectComparison", { name: c.name })}
                      checked={selected.some(({ id }) => id === c.id)}
                      disabled={
                        selected.length >= CAMPAIGN_COMPARISON_MAX &&
                        !selected.some(({ id }) => id === c.id)
                      }
                      onChange={(event) => {
                        if (event.currentTarget.checked) {
                          setSelected((items) =>
                            items.length < CAMPAIGN_COMPARISON_MAX
                              ? [...items, { id: c.id, name: c.name }]
                              : items,
                          );
                        } else {
                          removeSelection(c.id);
                        }
                      }}
                    />
                  </label>

                  <button
                    type="button"
                    disabled={openDraft.isPending}
                    className="flex min-h-24 w-full flex-wrap items-center justify-between gap-4 p-5 text-left hover:bg-sunken"
                    onClick={() => {
                      openDraft.reset();
                      if (c.status !== "draft") setDetail(c);
                      else if (c.hasHeaderImage) openDraft.mutate(c.id);
                      else setEditing({ initial: c });
                    }}
                  >
                    <span className="min-w-0">
                      <strong className="block break-words">{c.name}</strong>
                      <span className="mt-1 block text-sm text-muted">
                        {t(`marketing.${c.trigger}`)} · {t(`marketing.${c.channel}`)}
                      </span>
                    </span>
                    <span className="flex flex-wrap items-center gap-4 text-sm">
                      <span className="rounded-full bg-sunken px-3 py-1.5">
                        {t(`marketing.${c.status}`)}
                      </span>
                      <span>
                        {t("marketing.sent")}: {c.counts.sent}
                      </span>
                      <span>
                        {t("marketing.pending")}: {c.counts.pending + c.counts.processing}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {(page > 1 || query.data.pagination.total > 20) && (
            <div className="flex items-center justify-end gap-3">
              <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
                {t("inventory.previous")}
              </Button>
              <span className="text-sm">{page}</span>
              <Button
                variant="secondary"
                disabled={page * 20 >= query.data.pagination.total}
                onClick={() => setPage(page + 1)}
              >
                {t("inventory.next")}
              </Button>
            </div>
          )}
        </>
      )}
      {comparing && (
        <CampaignComparison
          viewerId={viewerId}
          ids={selected.map(({ id }) => id)}
          onClose={() => setComparing(false)}
        />
      )}
      {editing && (
        <CampaignEditor
          key={editing.initial?.id ?? "new"}
          initial={editing.initial}
          copy={editing.copy}
          contacts={editing.contacts}
          viewerId={viewerId}
          onClose={() => setEditing(null)}
          onSaved={(c, shouldReview) => {
            setEditing(null);
            setSaved(true);
            refresh();
            if (shouldReview) setReview(c);
          }}
        />
      )}
      {review && (
        <CampaignReview
          campaign={review}
          viewerId={viewerId}
          isOwner={isOwner}
          onClose={() => setReview(null)}
          onQueued={(c) => {
            setReview(null);
            setDetail({ ...c, emailLayout: review.emailLayout });
            refresh();
          }}
        />
      )}
      {detail && (
        <CampaignHistory
          initial={detail}
          viewerId={viewerId}
          onClose={() => setDetail(null)}
          onDuplicate={(c) => {
            setDetail(null);
            setEditing({
              initial: null,
              contacts: c.selectedContacts,
              copy: {
                ...campaignFields(c),
                name: `${c.name} · ${t("marketing.newCopy")}`.slice(0, 160),
              },
            });
          }}
        />
      )}
    </section>
  );
}
function CampaignComparison({
  viewerId,
  ids,
  onClose,
}: {
  viewerId: string;
  ids: string[];
  onClose: () => void;
}) {
  const { t } = useI18n();
  const result = useQuery({
    queryKey: ["marketing", "comparison", viewerId, ids],
    queryFn: () => api().marketing.compare(ids),
    refetchOnMount: "always",
    refetchInterval: 15000,
  });
  const metrics = [
    "pending",
    "processing",
    "sent",
    "skipped",
    "failed",
    "unknown",
    "cancelled",
  ] as const;
  const heading = "sticky left-0 z-10 border-b border-line bg-surface px-4 py-3 text-left";
  return (
    <Sheet
      open
      size="xl"
      onOpenChange={(open) => !open && onClose()}
      title={t("marketing.compare")}
    >
      <p className="mb-4 text-sm text-muted">{t("marketing.comparisonHelp")}</p>
      {result.isPaused ? (
        <ErrorState error={new NetworkError()} />
      ) : result.isError ? (
        <ErrorState error={result.error} onRetry={() => void result.refetch()} />
      ) : result.isPending || (result.isFetching && !result.isFetchedAfterMount) ? (
        <Skeleton className="h-56" />
      ) : (
        <section
          aria-label={t("marketing.comparisonMetrics")}
          // The scroll region needs keyboard access.
          tabIndex={0}
          className="max-w-full overflow-auto rounded-lg border border-line focus-visible:outline"
        >
          <table className="w-full text-sm">
            <caption className="sr-only">{t("marketing.comparisonMetrics")}</caption>
            <thead>
              <tr>
                <th scope="col" className={heading}>
                  {t("marketing.comparisonMetrics")}
                </th>
                {result.data.campaigns.map((campaign) => (
                  <th
                    key={campaign.id}
                    scope="col"
                    className="min-w-36 border-b border-line p-3 text-right"
                  >
                    <span className="block max-w-52 [overflow-wrap:anywhere]">{campaign.name}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(["status", "channel", ...metrics] as const).map((metric) => (
                <tr key={metric}>
                  <th scope="row" className={heading}>
                    {t(metric === "sent" ? "marketing.providerAccepted" : `marketing.${metric}`)}
                  </th>
                  {result.data.campaigns.map((campaign) => (
                    <td
                      key={campaign.id}
                      className="border-b border-line p-3 text-right tabular-nums"
                    >
                      {metric === "channel" || metric === "status"
                        ? t(`marketing.${campaign[metric]}`)
                        : campaign.counts[metric]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </Sheet>
  );
}

function CampaignEditor({
  initial,
  copy,
  contacts,
  viewerId,
  onClose,
  onSaved,
}: {
  initial: Campaign | null;
  copy?: CampaignDraft;
  contacts?: Campaign["selectedContacts"];
  viewerId: string;
  onClose: () => void;
  onSaved: (c: Campaign, review: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const online = useOnline();
  const baseline = useRef(
    initial ? campaignFields(initial) : (copy ?? template(t, "manual")),
  ).current;
  const [draft, setDraft] = useState(baseline);
  const selected = draft.audience.selectedClientIds;
  const [tags, setTags] = useState<string[]>(baseline.audience.tags);
  const smsField = useRef<HTMLTextAreaElement>(null);
  const previewText = usePreviewText();
  const [inactive, setInactive] = useState(baseline.audience.inactiveDays?.toString() ?? "");
  const [id] = useState(() => crypto.randomUUID());
  const [invalid, setInvalid] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [imagePreparing, setImagePreparing] = useState(false);
  const action = useRef(false);
  const layout = campaignEmailLayoutSchema.safeParse(draft.emailLayout);
  const candidate = campaignDraftSchema.safeParse({
    ...draft,
    ...(layout.success && { emailBody: campaignEmailLayoutText(layout.data) }),
    ...(draft.channel === "sms" && draft.emailLayout && { emailLayout: null }),
    audience: {
      ...draft.audience,
      tags,
      inactiveDays: inactive.trim() ? Number(inactive) : null,
    },
  });
  const dirty =
    !initial || !candidate.success || JSON.stringify(candidate.data) !== JSON.stringify(baseline);
  const {
    mutation: save,
    uncertain,
    disabled,
    changed,
  } = usePolicySubmission(
    candidate.success ? candidate.data : null,
    async (packet) => {
      if (!packet) throw Error("Invalid campaign draft");
      if (!initial) return api().marketing.create({ id, ...packet });
      try {
        return await api().marketing.update(initial.id, { ...packet, version: initial.version });
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          const current = await api().marketing.get(initial.id, true);
          if (
            current.status === "draft" &&
            current.version === initial.version + 1 &&
            JSON.stringify(
              campaignFields({
                ...current,
                emailLayout: packet.emailLayout === undefined ? undefined : current.emailLayout,
              }),
            ) === JSON.stringify(packet)
          )
            return current;
        }
        throw error;
      }
    },
    (c) => onSaved(c, action.current),
  );
  const set = <K extends keyof CampaignDraft>(key: K, value: CampaignDraft[K]) => {
    setDraft({ ...draft, [key]: value });
    changed();
    setInvalid(false);
  };
  const close = () => {
    if (save.isPending) return;
    if (dirty || uncertain) setDiscard(true);
    else onClose();
  };
  const submit = (review: boolean) => {
    if (imagePreparing) return;
    if (uncertain) {
      save.mutate();
      return;
    }
    action.current = review;
    setInvalid(!candidate.success);
    if (!candidate.success) return;
    if (
      selected &&
      ((draft.channel !== "sms" &&
        !campaignEmailHasBookingLink(candidate.data.emailBody, candidate.data.emailLayout)) ||
        (draft.channel !== "email" && !draft.smsBody.includes("{{booking_url}}")))
    ) {
      setInvalid(true);
      return;
    }
    if (initial && !dirty) {
      onSaved(initial, review);
      return;
    }
    save.mutate();
  };
  const error = (key: string) =>
    invalid && candidate.error?.issues.some((i) => i.path.join(".") === key)
      ? t("pos.invalidField")
      : undefined;
  if (lostMarketingAccess(save.error)) {
    return <MarketingAccessError error={save.error} onClose={onClose} />;
  }
  return (
    <>
      <UnsavedGuard dirty={dirty || uncertain} />
      <Sheet
        open
        onOpenChange={(v) => !v && close()}
        title={t(initial ? "admin.edit" : selected ? "marketing.invite" : "marketing.new")}
        size="lg"
        footer={
          <div className="flex flex-wrap justify-end gap-3">
            <Button variant="secondary" disabled={save.isPending} onClick={close}>
              {t("admin.cancel")}
            </Button>
            <Button
              variant="secondary"
              disabled={!online || save.isPending || uncertain || imagePreparing}
              onClick={() => submit(false)}
            >
              {t("marketing.saveDraft")}
            </Button>
            <Button
              disabled={!online || save.isPending || imagePreparing}
              loading={save.isPending}
              onClick={() => submit(true)}
            >
              {t(uncertain ? "timing.retry" : "marketing.saveAndReview")}
            </Button>
          </div>
        }
      >
        <form
          className="space-y-6"
          onSubmit={(e) => {
            e.preventDefault();
            submit(true);
          }}
        >
          <fieldset disabled={disabled || imagePreparing} className="space-y-5">
            {!selected && (
              <SelectField
                label={t("marketing.library")}
                value=""
                options={[
                  { value: "", label: t("marketing.library.choose") },
                  ...BASIC_TEMPLATES.map((trigger) => ({
                    value: `basic:${trigger}`,
                    label: `${t("marketing.library.basic")} · ${t(
                      trigger === "manual" ? "marketing.custom" : `marketing.${trigger}`,
                    )}`,
                  })),
                  ...CAMPAIGN_TEMPLATES.map((item) => ({
                    value: item.id,
                    label: `${t(`marketing.library.${item.category}`)} · ${item.copy[locale === "en" ? "en" : "es"].name}`,
                  })),
                ]}
                hint={t("marketing.library.hint")}
                onChange={(value) => {
                  const basic = BASIC_TEMPLATES.find((trigger) => value === `basic:${trigger}`);
                  const chosen = CAMPAIGN_TEMPLATES.find((item) => item.id === value);
                  if (!basic && !chosen) return;
                  const next = basic
                    ? template(t, basic)
                    : campaignTemplateDraft(chosen!, locale === "en" ? "en" : "es");
                  // A draft from the client list keeps its selected audience.
                  const { filter, clientIds } = draft.audience;
                  setDraft({
                    ...draft,
                    ...next,
                    emailLayout: draft.emailLayout === undefined ? undefined : null,
                    audience: {
                      ...next.audience,
                      ...(filter ? { filter } : {}),
                      ...(clientIds ? { clientIds } : {}),
                    },
                  });
                  setTags([]);
                  setInactive(next.audience.inactiveDays?.toString() ?? "");
                  changed();
                  setInvalid(false);
                }}
              />
            )}
            <TextField
              label={t("marketing.name")}
              value={draft.name}
              maxLength={160}
              onChange={(e) => set("name", e.target.value)}
              error={error("name")}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <SelectField
                label={t("marketing.channel")}
                value={draft.channel}
                options={(["email", "sms", "optimized"] as const).map((value) => ({
                  value,
                  label: t(`marketing.${value}`),
                }))}
                onChange={(v) => set("channel", v as CampaignDraft["channel"])}
                hint={
                  draft.channel === "sms" && draft.emailLayout
                    ? t("marketing.smsLayoutRemoval")
                    : undefined
                }
              />
              {!selected && (
                <SelectField
                  label={t("marketing.trigger")}
                  value={draft.trigger}
                  options={TRIGGERS.map((value) => ({ value, label: t(`marketing.${value}`) }))}
                  hint={t(`marketing.triggerHint.${draft.trigger}`)}
                  onChange={(v) => {
                    const trigger = v as CampaignDraft["trigger"];
                    setDraft({
                      ...draft,
                      trigger,
                      annualRule:
                        trigger === "annual" ? (draft.annualRule ?? DEFAULT_ANNUAL_RULE) : null,
                    });
                    changed();
                    setInvalid(false);
                    if (trigger === "inactive" && !inactive) setInactive("60");
                  }}
                />
              )}
            </div>
            {draft.trigger === "first_visit" && (
              <TextField
                label={t("marketing.delay")}
                type="number"
                min={0}
                max={525600}
                value={draft.delayMinutes}
                onChange={(e) => set("delayMinutes", Number(e.target.value))}
                error={error("delayMinutes")}
              />
            )}
            {draft.trigger === "annual" && draft.annualRule && (
              <AnnualRuleFields
                rule={draft.annualRule}
                onChange={(annualRule) => set("annualRule", annualRule)}
              />
            )}
            {!selected && (
              <SelectField
                label={t("marketing.sendWindow")}
                value={draft.sendWindow ?? ""}
                options={[
                  { value: "", label: t("marketing.sendWindow.any") },
                  ...SEND_WINDOWS.map((value) => ({
                    value,
                    label: t(`marketing.sendWindow.${value}`),
                  })),
                ]}
                onChange={(v) =>
                  set("sendWindow", v ? (v as NonNullable<CampaignDraft["sendWindow"]>) : null)
                }
              />
            )}
            {draft.trigger === "birthday" && (
              <TextField
                label={t("marketing.leadDays")}
                type="number"
                min={0}
                max={30}
                value={draft.birthdayLeadDays}
                onChange={(e) => set("birthdayLeadDays", Number(e.target.value))}
                error={error("birthdayLeadDays")}
              />
            )}
            {draft.channel !== "sms" && (
              <>
                <div className="space-y-2">
                  <TextField
                    label={t("marketing.subject")}
                    value={draft.subject}
                    maxLength={200}
                    onChange={(e) => set("subject", e.target.value)}
                    error={error("subject")}
                  />
                  <VariableButtons
                    onInsert={(variable) =>
                      set("subject", `${draft.subject}{{${variable}}}`.slice(0, 200))
                    }
                  />
                </div>
                <CampaignEmailEditor
                  body={draft.emailBody}
                  layout={draft.emailLayout}
                  onBodyChange={(value) => set("emailBody", value)}
                  onLayoutChange={(emailLayout, emailBody) => {
                    setDraft({ ...draft, emailLayout, emailBody });
                    changed();
                    setInvalid(false);
                  }}
                  onHeaderImageChange={(headerImage) => {
                    setDraft((current) =>
                      current.emailLayout
                        ? { ...current, emailLayout: { ...current.emailLayout, headerImage } }
                        : current,
                    );
                    changed();
                    setInvalid(false);
                  }}
                  onImagePreparing={setImagePreparing}
                  invalid={invalid && !!draft.emailLayout && !layout.success}
                  bodyError={error("emailBody")}
                />
              </>
            )}
            {draft.channel !== "email" && (
              <div className="space-y-2">
                <TextAreaField
                  ref={smsField}
                  label={t("marketing.smsBody")}
                  value={draft.smsBody}
                  rows={4}
                  maxLength={304}
                  onChange={(e) => set("smsBody", e.target.value)}
                  hint={t("marketing.smsCounter", {
                    length: draft.smsBody.length,
                    max: 304,
                    segments: smsSegments(previewText(draft.smsBody)).segments,
                  })}
                  error={error("smsBody")}
                />
                <VariableButtons
                  onInsert={(variable) =>
                    insertVariable(smsField.current, draft.smsBody, variable, (value) =>
                      set("smsBody", value.slice(0, 304)),
                    )
                  }
                />
              </div>
            )}
            <p className="text-xs text-muted">{t("marketing.variables")}</p>
            {selected ? (
              <InvitationContacts
                selected={selected}
                contacts={initial?.selectedContacts ?? contacts}
                viewerId={viewerId}
                feedback={
                  invalid && !selected.length ? t("marketing.invitationRequired") : undefined
                }
                onChange={(selectedClientIds) =>
                  set("audience", { ...draft.audience, selectedClientIds })
                }
              />
            ) : (
              <fieldset className="space-y-4 rounded-xl border border-line p-4">
                <legend className="px-1 font-semibold">{t("marketing.audience")}</legend>
                {(draft.audience.filter || draft.audience.clientIds) && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-sunken p-3">
                    <p className="text-sm">
                      {draft.audience.clientIds
                        ? t("marketing.audienceSelection", {
                            count: draft.audience.clientIds.length,
                          })
                        : t("marketing.audienceFilter", {
                            summary: audienceFilterSummary(t, draft.audience.filter ?? {}),
                          })}
                    </p>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        const { filter: _f, clientIds: _c, ...rest } = draft.audience;
                        set("audience", rest);
                      }}
                    >
                      {t("marketing.audienceRemove")}
                    </Button>
                  </div>
                )}
                {!draft.audience.clientIds && (
                  <AudiencePicker
                    viewerId={viewerId}
                    segment={draft.audience.filter?.segment}
                    lockedFilter={Boolean(
                      draft.audience.filter &&
                      Object.keys(draft.audience.filter).some(
                        (key) => key !== "segment" && key !== "lapsedDays",
                      ),
                    )}
                    tags={tags}
                    onSegmentChange={(segment) => {
                      const { filter, ...rest } = draft.audience;
                      const { segment: _s, lapsedDays: _l, ...others } = filter ?? {};
                      const next = segment ? { ...others, segment } : others;
                      set("audience", Object.keys(next).length ? { ...rest, filter: next } : rest);
                    }}
                    onTagsChange={(next) => {
                      setTags(next);
                      changed();
                    }}
                    error={error("audience.tags")}
                  />
                )}
                <TextField
                  label={t("marketing.inactiveDays")}
                  type="number"
                  min={1}
                  max={3650}
                  value={inactive}
                  onChange={(e) => {
                    setInactive(e.target.value);
                    changed();
                  }}
                  error={error("audience.inactiveDays")}
                />
                <label className="flex min-h-11 items-center gap-3">
                  <Checkbox
                    className="size-5 accent-accent"
                    checked={draft.audience.noFutureAppointments}
                    onChange={(e) =>
                      set("audience", { ...draft.audience, noFutureAppointments: e.target.checked })
                    }
                  />
                  {t("marketing.noFuture")}
                </label>
              </fieldset>
            )}
            <section
              className="rounded-xl border border-line bg-sunken p-5"
              aria-label={t("marketing.preview")}
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{t("marketing.preview")}</h3>
                <Button
                  variant="secondary"
                  disabled={!online || save.isPending || uncertain || imagePreparing}
                  onClick={() => submit(true)}
                >
                  {t("marketing.sendTest")}
                </Button>
              </div>
              <p className="mb-3 text-xs text-muted">{t("marketing.previewHelp")}</p>
              {draft.channel !== "sms" && (
                <strong className="block break-words">{previewText(draft.subject)}</strong>
              )}
              <CampaignEmailPreview
                body={draft.channel === "sms" ? draft.smsBody : draft.emailBody}
                layout={draft.channel === "sms" ? null : draft.emailLayout}
              />
            </section>
          </fieldset>
          {invalid && (
            <p role="alert" className="text-danger-fg">
              {t(
                invalid && candidate.success && selected
                  ? "marketing.invitationLinkRequired"
                  : "marketing.invalid",
              )}
            </p>
          )}
          {uncertain && <p role="alert">{t("timing.uncertain")}</p>}
          {save.isError && <ErrorState error={save.error} />}
        </form>
      </Sheet>
      <ConfirmDialog
        open={discard}
        onOpenChange={setDiscard}
        title={t("admin.unsaved.title")}
        description={t(uncertain ? "timing.uncertain" : "admin.unsaved.body")}
        confirmLabel={t("admin.unsaved.leave")}
        cancelLabel={t("admin.unsaved.stay")}
        destructive
        onConfirm={onClose}
      />
    </>
  );
}
export function campaignScheduledInstant(value: string, timeZone: string): string | null {
  if (!value) return null;
  const [date, time] = value.split("T");
  if (!date || !time) throw Error("Invalid delivery time");
  const instant = zonedInstant(date, time, timeZone);
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(instant));
  if (`${localDateOf(instant, timeZone)}T${formatted}` !== value)
    throw Error("This local time does not exist");
  return instant;
}
function useCampaignDeliveryTest(campaign: Campaign) {
  return useMutation({
    mutationFn: ({
      smsReview,
      ...request
    }: CampaignTestRequest & { smsReview?: CampaignSmsTestReview; replacesRequestId?: string }) =>
      api().marketing.testDelivery(campaign.id, request, smsReview),
  });
}

function CampaignTestButton({
  test,
  disabled,
  smsReview,
  version,
}: {
  test: ReturnType<typeof useCampaignDeliveryTest>;
  disabled: boolean;
  smsReview?: CampaignSmsTestReview;
  version: number;
}) {
  const { t } = useI18n();
  const targetId = useId();
  const lastFour = smsReview?.lastFour;
  const sameReview = !smsReview || test.variables?.smsReview?.reviewToken === smsReview.reviewToken;
  const result = sameReview ? test.data : undefined;
  const error = sameReview ? test.error : null;
  const status = result?.status;
  const retry = Boolean(error) || status === "pending";
  const conflict =
    error instanceof ApiError &&
    (error.code === "version_conflict" || error.code === "sync_generation_changed");
  const labels = lastFour
    ? ({
        send: "marketing.testSms",
        check: "marketing.testSmsCheck",
        again: "marketing.testSmsAgain",
        accepted: "marketing.testSmsSent",
        rejected: "marketing.testSmsRejected",
        failed: "marketing.testSmsFailed",
      } as const)
    : ({
        send: "marketing.testEmail",
        check: "marketing.testEmailCheck",
        again: "marketing.testEmailAgain",
        accepted: "marketing.testEmailSent",
        rejected: "marketing.testEmailRejected",
        failed: "marketing.testEmailFailed",
      } as const);
  const request = () => {
    const requestId = retry ? (result?.requestId ?? test.variables?.requestId) : undefined;
    const mode = retry ? "check" : status === "unconfirmed" ? "replace_unconfirmed" : "send";
    test.mutate({
      version,
      smsReview,
      replacesRequestId:
        smsReview && mode === "replace_unconfirmed" ? result?.requestId : undefined,
      requestId: requestId ?? crypto.randomUUID(),
      mode,
    });
  };
  return (
    <div className="space-y-2">
      {lastFour && (
        <p id={targetId} className="text-sm text-muted">
          {t("marketing.testSmsTarget", { lastFour })}
        </p>
      )}
      {smsReview && (
        <div className="rounded-lg border border-line bg-sunken p-3 text-sm">
          <p className="font-medium">{t("marketing.sms")}</p>
          <p className="whitespace-pre-wrap break-words">{smsReview.message}</p>
        </div>
      )}
      <Button
        type="button"
        variant="secondary"
        aria-describedby={smsReview ? targetId : undefined}
        loading={test.isPending}
        disabled={disabled || conflict}
        onClick={request}
      >
        {t(
          retry && !conflict ? labels.check : status === "unconfirmed" ? labels.again : labels.send,
        )}
      </Button>
      <p role="status" className="text-sm text-success-fg">
        {status === "accepted" && t(labels.accepted)}
        {status === "pending" && t("marketing.testEmailPending")}
        {status === "not_requested" && t("marketing.testEmailNotRequested")}
      </p>
      {(error || status === "unconfirmed" || status === "rejected") && (
        <p role="alert" className="text-sm text-danger-fg">
          {t(
            conflict
              ? "marketing.testEmailChanged"
              : status === "rejected"
                ? labels.rejected
                : labels.failed,
          )}
        </p>
      )}
    </div>
  );
}

function CampaignReview({
  campaign,
  viewerId,
  isOwner,
  onClose,
  onQueued,
}: {
  campaign: Campaign;
  viewerId: string;
  isOwner: boolean;
  onClose: () => void;
  onQueued: (c: Campaign) => void;
}) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const [later, setLater] = useState(false);
  const [date, setDate] = useState("");
  const [discard, setDiscard] = useState(false);
  const audience = useQuery({
    queryKey: ["marketing", "preview", viewerId, campaign.id, campaign.version],
    queryFn: () => api().marketing.preview(campaign.id),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const capabilities = useQuery({
    queryKey: ["marketing", "capabilities", viewerId],
    queryFn: () => api().marketing.capabilities(),
  });
  const smsReview = audience.data?.smsTest;
  const testEmail = useCampaignDeliveryTest(campaign);
  const testSms = useCampaignDeliveryTest(campaign);
  const testing = testEmail.isPending || testSms.isPending;
  const reviewMatches =
    audience.data?.campaignId === campaign.id && audience.data.version === campaign.version;
  let scheduledFor: string | null = null,
    invalidDate = false;
  try {
    if (later) {
      scheduledFor = campaignScheduledInstant(date, timeZone);
      if (!scheduledFor || new Date(scheduledFor).getTime() <= Date.now()) invalidDate = true;
    }
  } catch {
    invalidDate = true;
  }
  const packet: CampaignQueue | null = audience.data
    ? { version: campaign.version, audienceHash: audience.data.audienceHash, scheduledFor }
    : null;
  const {
    mutation: queue,
    uncertain,
    disabled,
    changed,
  } = usePolicySubmission(
    packet,
    async (input) => {
      if (!input) throw Error("Review audience first");
      return api().marketing.queue(campaign.id, input);
    },
    onQueued,
  );
  const configured =
    capabilities.data?.worker &&
    (campaign.channel === "email"
      ? capabilities.data.email
      : campaign.channel === "sms"
        ? capabilities.data.sms
        : capabilities.data.email || capabilities.data.sms);
  const close = () => {
    if (queue.isPending || testing) return;
    if (uncertain) setDiscard(true);
    else onClose();
  };
  const accessError = [
    audience.error,
    capabilities.error,
    queue.error,
    testEmail.error,
    testSms.error,
  ].find(lostMarketingAccess);
  if (accessError) return <MarketingAccessError error={accessError} onClose={onClose} />;
  return (
    <>
      <UnsavedGuard dirty={uncertain} />
      <Sheet
        open
        onOpenChange={(v) => !v && close()}
        title={t("marketing.review")}
        description={t("marketing.reviewHelp")}
        footer={
          <div className="flex flex-wrap justify-end gap-3">
            <Button variant="secondary" onClick={close} disabled={queue.isPending || testing}>
              {t("admin.cancel")}
            </Button>
            <Button
              loading={queue.isPending}
              disabled={
                !online ||
                queue.isPending ||
                testing ||
                (!uncertain &&
                  (!configured ||
                    !audience.data ||
                    audience.isFetching ||
                    invalidDate ||
                    (campaign.trigger === "manual" && !audience.data.eligible)))
              }
              onClick={() => queue.mutate()}
            >
              {t(
                uncertain
                  ? "timing.retry"
                  : campaign.trigger === "manual"
                    ? later
                      ? "marketing.scheduleLater"
                      : "marketing.schedule"
                    : campaign.trigger === "annual"
                      ? "marketing.activateAnnual"
                      : "marketing.activate",
              )}
            </Button>
          </div>
        }
      >
        <div className="space-y-5">
          <h3 className="font-semibold">{campaign.name}</h3>
          {campaign.emailLayout && (
            <SavedCampaignEmailPreview subject={campaign.subject} layout={campaign.emailLayout} />
          )}
          {audience.isPending ? (
            <Skeleton className="h-32" />
          ) : audience.isError ? (
            <ErrorState error={audience.error} onRetry={() => void audience.refetch()} />
          ) : (
            <>
              <p className="text-heading">
                {t("marketing.eligible", { count: audience.data.eligible })}
              </p>
              <p className="text-sm">
                {t("marketing.email")}: {audience.data.email} · {t("marketing.sms")}:{" "}
                {audience.data.sms}
              </p>
              {audience.data.excluded > 0 && (
                <ExclusionBreakdown
                  excluded={audience.data.excluded}
                  exclusions={audience.data.exclusions}
                  trigger={campaign.trigger}
                />
              )}
              {!!audience.data.sample.length && (
                <ul className="divide-y divide-line">
                  {audience.data.sample.map((c) => (
                    <li className="flex justify-between gap-3 py-2 text-sm" key={c.clientId}>
                      <span>{c.name}</span>
                      <span>{t(`marketing.${c.channel}`)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {campaign.trigger !== "manual" && (
            <p className="text-sm text-muted">
              {campaign.trigger === "annual" && campaign.annualRule
                ? t("marketing.automaticHelp.annual", {
                    date: annualRuleLabel(t, locale, campaign.annualRule),
                  })
                : t(`marketing.automaticHelp.${campaign.trigger}`)}
            </p>
          )}
          {isOwner && reviewMatches && !audience.isError && (
            <>
              {capabilities.data?.canTestEmail && campaign.channel !== "sms" && (
                <CampaignTestButton
                  test={testEmail}
                  version={campaign.version}
                  // The test only depends on the saved version, so a recount doesn't block it.
                  disabled={!online || testing || queue.isPending}
                />
              )}
              {smsReview && campaign.channel !== "email" && (
                <CampaignTestButton
                  test={testSms}
                  version={campaign.version}
                  disabled={!online || audience.isFetching || testing || queue.isPending}
                  smsReview={smsReview}
                />
              )}
            </>
          )}
          {capabilities.isError ? (
            <ErrorState error={capabilities.error} />
          ) : (
            capabilities.isSuccess &&
            !configured && (
              <p role="status" className="rounded-lg border border-line bg-sunken p-4 text-sm">
                {t("marketing.notConfigured")}
              </p>
            )
          )}
          <fieldset disabled={disabled} className="space-y-4">
            <SelectField
              label={t(
                campaign.trigger === "manual" ? "marketing.timing.manual" : "marketing.timing",
              )}
              value={later ? "later" : "now"}
              options={[
                {
                  value: "now",
                  label: t(
                    campaign.trigger === "manual" ? "marketing.now.manual" : "marketing.now",
                  ),
                },
                { value: "later", label: t("marketing.later") },
              ]}
              onChange={(v) => {
                setLater(v === "later");
                changed();
              }}
            />
            {later && (
              <TextField
                label={`${t("marketing.date")} (${timeZone})`}
                type="datetime-local"
                value={date}
                onChange={(e) => {
                  setDate(e.target.value);
                  changed();
                }}
                error={invalidDate ? t("pos.invalidField") : undefined}
              />
            )}
            <Button
              variant="secondary"
              disabled={audience.isFetching}
              onClick={() => {
                changed();
                void audience.refetch();
              }}
            >
              {t("marketing.refresh")}
            </Button>
          </fieldset>
          {uncertain && <p role="alert">{t("timing.uncertain")}</p>}
          {queue.isError && <ErrorState error={queue.error} />}
        </div>
      </Sheet>
      <ConfirmDialog
        open={discard}
        onOpenChange={setDiscard}
        title={t("admin.unsaved.title")}
        description={t("timing.uncertain")}
        confirmLabel={t("admin.unsaved.leave")}
        cancelLabel={t("admin.unsaved.stay")}
        onConfirm={onClose}
      />
    </>
  );
}
function CampaignHistory({
  initial,
  viewerId,
  onClose,
  onDuplicate,
}: {
  initial: Campaign;
  viewerId: string;
  onClose: () => void;
  onDuplicate: (c: Campaign) => void;
}) {
  const { t, locale, timeZone } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const [page, setPage] = useState(1);
  const [confirm, setConfirm] = useState(false);
  const query = useQuery({
    queryKey: ["marketing", "campaign", viewerId, initial.id],
    queryFn: () => api().marketing.get(initial.id, true),
    initialData: initial,
    refetchInterval: 5000,
  });
  const c = query.data;
  const deliveries = useQuery({
    queryKey: ["marketing", "deliveries", viewerId, c.id, page],
    queryFn: () => api().marketing.deliveries(c.id, { page }),
    refetchInterval: 5000,
  });
  const cancel = useMutation({
    mutationFn: () => api().marketing.cancel(c.id, c.version),
    onSuccess: () => {
      setConfirm(false);
      void queries.invalidateQueries({ queryKey: ["marketing"] });
    },
  });
  const accessError = [query.error, deliveries.error, cancel.error].find(lostMarketingAccess);
  if (accessError) return <MarketingAccessError error={accessError} onClose={onClose} />;
  return (
    <>
      <Sheet
        open
        onOpenChange={(v) => !v && !cancel.isPending && onClose()}
        title={c.name}
        size="lg"
        footer={
          <div className="flex flex-wrap justify-end gap-3">
            <Button
              variant="secondary"
              disabled={c.hasHeaderImage && !c.emailLayout?.headerImage}
              onClick={() => onDuplicate(c)}
            >
              {t("marketing.duplicate")}
            </Button>
            {["scheduled", "active"].includes(c.status) && (
              <Button variant="danger" disabled={!online} onClick={() => setConfirm(true)}>
                {t("marketing.cancel")}
              </Button>
            )}
          </div>
        }
      >
        <div className="space-y-5">
          <p className="text-sm text-muted">
            {t(`marketing.${c.status}`)} · {t(`marketing.${c.trigger}`)}
          </p>
          {c.emailLayout && (
            <SavedCampaignEmailPreview subject={c.subject} layout={c.emailLayout} />
          )}
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {Object.entries(c.counts).map(([key, value]) => (
              <div key={key} className="rounded-xl border border-line p-4">
                <dt className="text-sm text-muted">
                  {t(`marketing.${key as keyof Campaign["counts"]}`)}
                </dt>
                <dd className="mt-2 text-xl font-semibold">{formatNumber(value, locale)}</dd>
              </div>
            ))}
          </dl>
          {c.counts.unknown > 0 && (
            <p role="status" className="text-sm text-warning-fg">
              {t("marketing.unknownHelp")}
            </p>
          )}
          <CampaignAttributionPanel campaignId={c.id} viewerId={viewerId} />
          <h3 className="font-semibold">{t("marketing.deliveries")}</h3>
          {deliveries.isPending ? (
            <Skeleton className="h-32" />
          ) : deliveries.isError ? (
            <ErrorState error={deliveries.error} />
          ) : (
            <>
              {!deliveries.data.deliveries.length ? (
                <p className="text-sm text-muted">{t("marketing.noDeliveries")}</p>
              ) : (
                <ul className="divide-y divide-line">
                  {deliveries.data.deliveries.map((d) => (
                    <li key={d.id} className="flex flex-wrap justify-between gap-3 py-3 text-sm">
                      <div>
                        <strong>{d.clientName}</strong>
                        <p className="text-muted">
                          {t(`marketing.${d.channel}`)} ·{" "}
                          {new Intl.DateTimeFormat(locale, {
                            dateStyle: "medium",
                            timeStyle: "short",
                            timeZone,
                          }).format(new Date(d.sentAt ?? d.createdAt))}
                        </p>
                      </div>
                      <span>{t(`marketing.${d.status}`)}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex justify-end gap-3">
                <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
                  {t("inventory.previous")}
                </Button>
                <span className="self-center">{page}</span>
                <Button
                  variant="secondary"
                  disabled={page * 20 >= deliveries.data.pagination.total}
                  onClick={() => setPage(page + 1)}
                >
                  {t("inventory.next")}
                </Button>
              </div>
            </>
          )}
          {query.isError && <ErrorState error={query.error} />}
        </div>
      </Sheet>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("marketing.cancel")}
        description={t("marketing.cancelHelp")}
        confirmLabel={t("marketing.cancel")}
        cancelLabel={t("admin.cancel")}
        destructive
        pending={cancel.isPending}
        onConfirm={() => cancel.mutate()}
      >
        {cancel.isError && <ErrorState error={cancel.error} />}
      </ConfirmDialog>
    </>
  );
}

const MONTHS = Array.from({ length: 12 }, (_, index) => index + 1);
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7];
const NTHS = [1, 2, 3, 4, 5, -1] as const;

/** A fixed yearly date, or the nth (or last) weekday of a month. */
function AnnualRuleFields({
  rule,
  onChange,
}: {
  rule: CampaignAnnualRule;
  onChange: (rule: CampaignAnnualRule) => void;
}) {
  const { t, locale } = useI18n();
  const monthName = (month: number) =>
    new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
      new Date(Date.UTC(2026, month - 1, 1)),
    );
  const weekdayName = (weekday: number) =>
    new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
      // 2026-06-01 is a Monday.
      new Date(Date.UTC(2026, 5, weekday)),
    );
  return (
    <fieldset className="grid gap-4 rounded-xl border border-line p-4 sm:grid-cols-2">
      <legend className="px-1 font-semibold">{t("marketing.annualRule")}</legend>
      <SelectField
        label={t("marketing.annualKind")}
        value={rule.kind}
        options={(["date", "weekday"] as const).map((value) => ({
          value,
          label: t(`marketing.annualKind.${value}`),
        }))}
        onChange={(kind) =>
          onChange(
            kind === "date"
              ? { kind: "date", month: rule.month, day: 1 }
              : { kind: "weekday", month: rule.month, weekday: 1, nth: 1 },
          )
        }
      />
      <SelectField
        label={t("marketing.annualMonth")}
        value={String(rule.month)}
        options={MONTHS.map((month) => ({ value: String(month), label: monthName(month) }))}
        onChange={(value) => onChange({ ...rule, month: Number(value) })}
      />
      {rule.kind === "date" ? (
        <TextField
          label={t("marketing.annualDay")}
          type="number"
          min={1}
          max={31}
          value={rule.day}
          onChange={(e) =>
            onChange({ ...rule, day: Math.min(31, Math.max(1, Number(e.target.value) || 1)) })
          }
        />
      ) : (
        <>
          <SelectField
            label={t("marketing.annualNth")}
            value={String(rule.nth)}
            options={NTHS.map((nth) => ({ value: String(nth), label: t(`marketing.nth.${nth}`) }))}
            onChange={(value) => onChange({ ...rule, nth: Number(value) as typeof rule.nth })}
          />
          <SelectField
            label={t("marketing.annualWeekday")}
            value={String(rule.weekday)}
            options={WEEKDAYS.map((weekday) => ({
              value: String(weekday),
              label: weekdayName(weekday),
            }))}
            onChange={(value) => onChange({ ...rule, weekday: Number(value) })}
          />
        </>
      )}
    </fieldset>
  );
}

/** Appointments and net collection from recipients after each delivery (last touch). */
function CampaignAttributionPanel({
  campaignId,
  viewerId,
}: {
  campaignId: string;
  viewerId: string;
}) {
  const { t, locale } = useI18n();
  const [days, setDays] = useState(String(CAMPAIGN_ATTRIBUTION_DAYS_DEFAULT));
  const window = Number(days) >= 1 && Number(days) <= 90 ? Number(days) : undefined;
  const query = useQuery({
    queryKey: ["marketing", "attribution", viewerId, campaignId, window],
    queryFn: () => api().marketing.attribution(campaignId, window),
    enabled: window !== undefined,
  });
  return (
    <section aria-label={t("marketing.attribution")} className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="font-semibold">{t("marketing.attribution")}</h3>
          <p className="text-sm text-muted">
            {t("marketing.attribution.window", {
              days: window ?? CAMPAIGN_ATTRIBUTION_DAYS_DEFAULT,
            })}
          </p>
        </div>
        <TextField
          label={t("marketing.attribution.days")}
          type="number"
          min={1}
          max={90}
          value={days}
          onChange={(e) => setDays(e.target.value)}
          className="w-44"
        />
      </div>
      {query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <Skeleton className="h-20" />
      ) : (
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {(
            [
              ["marketing.attribution.sent", String(query.data.sent)],
              ["marketing.attribution.appointments", String(query.data.appointments)],
              ["marketing.attribution.clients", String(query.data.clients)],
              ["marketing.attribution.net", formatMoney(query.data.netCents, "EUR", locale)],
            ] as const
          ).map(([key, value]) => (
            <div key={key} className="rounded-xl border border-line p-4">
              <dt className="text-sm text-muted">{t(key)}</dt>
              <dd className="mt-2 text-xl font-semibold">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** Marketing overview: campaign KPIs with bookings and revenue attributed to them. */
export function MarketingResults({ viewerId }: { viewerId: string }) {
  const { t, locale, timeZone } = useI18n();
  const query = useQuery({
    queryKey: ["marketing", "overview", viewerId],
    queryFn: () => api().marketing.overview(),
  });
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <Skeleton className="h-32" />;
  const { totals, campaigns, days } = query.data;
  return (
    <section aria-label={t("marketing.overview.title")} className="mb-6 space-y-4">
      <div>
        <h2 className="text-heading">{t("marketing.overview.title")}</h2>
        <p className="mt-1 text-sm text-muted">{t("marketing.overview.help", { days })}</p>
      </div>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {(
          [
            ["marketing.overview.active", String(totals.active)],
            ["marketing.attribution.sent", String(totals.sent)],
            ["marketing.attribution.appointments", String(totals.appointments)],
            ["marketing.attribution.net", formatMoney(totals.netCents, "EUR", locale)],
          ] as const
        ).map(([key, value]) => (
          <div key={key} className="rounded-xl border border-line bg-surface p-4">
            <dt className="text-sm text-muted">{t(key)}</dt>
            <dd className="mt-2 text-xl font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {campaigns.length ? (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-left text-sm">
            <thead className="bg-sunken text-muted">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">
                  {t("marketing.overview.campaign")}
                </th>
                <th scope="col" className="px-4 py-3 font-medium">
                  {t("marketing.overview.lastSent")}
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  {t("marketing.attribution.sent")}
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  {t("marketing.attribution.appointments")}
                </th>
                <th scope="col" className="px-4 py-3 text-right font-medium">
                  {t("marketing.attribution.net")}
                </th>
              </tr>
            </thead>
            <tbody>
              {campaigns.map((row) => (
                <tr key={row.campaignId} className="border-t border-line">
                  <td className="px-4 py-2.5">
                    <strong className="block break-words">{row.name}</strong>
                    <span className="text-muted">
                      {t(`marketing.${row.status}`)} · {t(`marketing.${row.trigger}`)}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">
                    {row.lastSentAt
                      ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone }).format(
                          new Date(row.lastSentAt),
                        )
                      : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{row.sent}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">{row.appointments}</td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    {formatMoney(row.netCents, "EUR", locale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-muted">{t("marketing.overview.empty")}</p>
      )}
    </section>
  );
}

/** "the last Friday of November" / "1 December": the yearly date in words. */
function annualRuleLabel(t: Translator, locale: string, rule: CampaignAnnualRule) {
  const month = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(2026, rule.month - 1, 1)),
  );
  if (rule.kind === "date") return t("marketing.annualDate", { day: rule.day, month });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    // 2026-06-01 is a Monday.
    new Date(Date.UTC(2026, 5, rule.weekday)),
  );
  return t("marketing.annualWeekdayDate", {
    nth: t(`marketing.nth.${rule.nth}` as TranslationKey).toLowerCase(),
    weekday,
    month,
  });
}

/** Why clients were left out of the audience, each reason with a way to resolve it. */
function ExclusionBreakdown({
  excluded,
  exclusions,
  trigger,
}: {
  excluded: number;
  exclusions?: {
    notDue: number;
    noPermission: number;
    noContact: number;
    duplicate: number;
    unavailable: number;
  };
  trigger: Campaign["trigger"];
}) {
  const { t } = useI18n();
  const reasons = exclusions
    ? (["noPermission", "noContact", "notDue", "duplicate", "unavailable"] as const).filter(
        (key) => exclusions[key] > 0,
      )
    : [];
  return (
    <div className="space-y-2 rounded-lg border border-line p-3 text-sm">
      <p className="font-medium">{t("marketing.excluded", { count: excluded })}</p>
      {reasons.length > 0 && (
        <ul className="space-y-1.5">
          {reasons.map((key) => (
            <li key={key} className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                {t(
                  key === "notDue"
                    ? trigger === "manual"
                      ? "marketing.exclusion.filters"
                      : "marketing.exclusion.notDue"
                    : `marketing.exclusion.${key}`,
                  { count: exclusions?.[key] ?? 0 },
                )}
              </span>
              {(key === "noPermission" || key === "noContact") && (
                <Link
                  to="/admin/clients"
                  search={{ page: 1, sort: "name", order: "asc" }}
                  className="text-accent-text underline underline-offset-2"
                >
                  {t(`marketing.exclusion.${key}.fix`)}
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Automatic groups and tag groups with their sizes, instead of typing group names. */
function AudiencePicker({
  viewerId,
  segment,
  lockedFilter,
  tags,
  onSegmentChange,
  onTagsChange,
  error,
}: {
  viewerId: string;
  segment?: ClientSegment;
  /** A booking or search filter from the client list stays as it is. */
  lockedFilter: boolean;
  tags: string[];
  onSegmentChange: (segment: ClientSegment | undefined) => void;
  onTagsChange: (tags: string[]) => void;
  error?: string;
}) {
  const { t, locale } = useI18n();
  const segments = useQuery({
    queryKey: ["admin", "clients", "segments", viewerId],
    queryFn: () => api().admin.clients.segments(),
    retry: false,
  });
  const groups = useQuery({
    queryKey: ["admin", "clients", "groups", viewerId],
    queryFn: () => api().admin.clients.groups(),
    retry: false,
  });
  const tag = tags.length === 1 ? tags[0] : undefined;
  const count = useQuery({
    queryKey: ["admin", "clients", "audience-count", viewerId, segment ?? "", tag ?? ""],
    queryFn: () =>
      api().admin.clients.list({
        page: 1,
        pageSize: 1,
        sort: "name",
        order: "asc",
        ...(segment ? { segment } : {}),
        ...(tag ? { tag } : {}),
      }),
    enabled: tags.length <= 1,
    retry: false,
  });
  const groupNames = [
    ...new Set([...(groups.data?.groups ?? []).map((group) => group.name), ...tags]),
  ];
  const number = (value: number) => formatNumber(value, locale);
  const upperBound = (groups.data?.groups ?? [])
    .filter((group) => tags.includes(group.name))
    .reduce((sum, group) => sum + group.count, 0);
  return (
    <div className="space-y-4">
      {!lockedFilter && (
        <SelectField
          label={t("marketing.audience.segment")}
          value={segment ?? ""}
          options={[
            { value: "", label: t("marketing.audience.everyone") },
            ...(segments.data?.segments ?? []).map((entry) => ({
              value: entry.segment,
              label: `${segmentLabel(t, entry.segment, segments.data?.lapsedDays)} (${number(entry.count)})`,
            })),
          ]}
          onChange={(value) => onSegmentChange((value || undefined) as ClientSegment | undefined)}
        />
      )}
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t("marketing.tags")}</legend>
        {groupNames.length ? (
          <div className="flex flex-wrap gap-2">
            {groupNames.map((name) => {
              const checked = tags.includes(name);
              const size = groups.data?.groups.find((group) => group.name === name)?.count;
              return (
                <label
                  key={name}
                  className="flex min-h-11 cursor-pointer items-center gap-2 rounded-full border border-line bg-surface px-3 text-sm has-[:checked]:border-accent has-[:checked]:bg-sunken"
                >
                  <Checkbox
                    className="size-4"
                    checked={checked}
                    onChange={(event) =>
                      onTagsChange(
                        event.currentTarget.checked
                          ? [...tags, name]
                          : tags.filter((item) => item !== name),
                      )
                    }
                  />
                  <span>{name}</span>
                  {size !== undefined && <span className="text-muted">{number(size)}</span>}
                </label>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-muted">{t("marketing.tags.none")}</p>
        )}
        <p className="text-sm text-muted">{t("marketing.tagsHelp")}</p>
        {error && <p className="text-sm text-danger-fg">{error}</p>}
      </fieldset>
      <p role="status" className="rounded-lg bg-sunken p-3 text-sm">
        {tags.length > 1
          ? t("marketing.audience.upTo", { count: upperBound, value: number(upperBound) })
          : count.data
            ? t("marketing.audience.count", {
                count: count.data.total,
                value: number(count.data.total),
              })
            : t("marketing.audience.counting")}
      </p>
    </div>
  );
}
