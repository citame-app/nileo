import { type Promotion, promotionInputSchema } from "@sob/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { EmptyState, ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { dateFormatter, formatMoney, formatNumber, localDateOf } from "~/lib/format";
import { promotionTimingConditions, promotionWeekday } from "~/lib/promotion-timing";
import { zonedInstant } from "~/lib/zoned";
import { usePolicySubmission } from "../policy-submission";
import { UnsavedGuard } from "../unsaved-guard";
import { centsInput, inputCents } from "./money";

/** The four kinds of offer the hub starts from; each opens a short form with defaults. */
export const PROMOTION_TYPES = ["flash", "happyHours", "lastMinute", "code"] as const;
export type PromotionType = (typeof PROMOTION_TYPES)[number];

/** Which hub card a saved promotion belongs to. */
export function promotionType(promotion: Pick<Promotion, "showOnline" | "timing">): PromotionType {
  if (promotion.showOnline) return "flash";
  if (promotion.timing?.lastMinuteHours) return "lastMinute";
  if (promotion.timing) return "happyHours";
  return "code";
}

export function PromotionsView({ onPeakPrices }: { onPeakPrices?: () => void } = {}) {
  const { t, locale, timeZone } = useI18n();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<
    { initial: Promotion | null; type?: PromotionType } | undefined
  >();
  const [saved, setSaved] = useState(false);
  const query = useQuery({
    queryKey: ["rewards", "promotions", page, search],
    queryFn: () => api().rewards.promotions(page, search),
    refetchOnMount: "always",
  });
  const active = (type: PromotionType) =>
    (query.data?.promotions ?? []).filter((p) => p.active && promotionType(p) === type).length;
  const percent = (value: number) => `${formatNumber(value / 100, locale)} %`;
  return (
    <section aria-label={t("promotions.title")} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-heading">{t("promotions.title")}</h3>
        <Button
          variant="secondary"
          disabled={editing !== undefined}
          onClick={() => {
            setEditing({ initial: null });
            setSaved(false);
          }}
        >
          {t("promotions.new")}
        </Button>
      </div>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label={t("promotions.types")}>
        {PROMOTION_TYPES.map((type) => {
          const count = active(type);
          return (
            <li
              key={type}
              className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4"
            >
              <div className="flex items-start justify-between gap-2">
                <strong>{t(`promotions.type.${type}`)}</strong>
                <span
                  className={
                    count
                      ? "rounded-full bg-success-soft px-2 py-0.5 text-xs text-success-fg"
                      : "rounded-full bg-sunken px-2 py-0.5 text-xs text-muted"
                  }
                >
                  {count ? t("promotions.type.active", { count }) : t("promotions.type.inactive")}
                </span>
              </div>
              <p className="flex-1 text-sm text-muted">{t(`promotions.type.${type}.help`)}</p>
              <Button
                variant="secondary"
                disabled={editing !== undefined}
                onClick={() => {
                  setEditing({ initial: null, type });
                  setSaved(false);
                }}
              >
                {t(`promotions.type.${type}.create`)}
              </Button>
            </li>
          );
        })}
        {onPeakPrices && (
          <li className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4 sm:col-span-2 xl:col-span-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <strong>{t("promotions.type.peak")}</strong>
                <p className="text-sm text-muted">{t("promotions.type.peak.help")}</p>
              </div>
              <Button variant="ghost" onClick={onPeakPrices}>
                {t("promotions.type.peak.open")}
              </Button>
            </div>
          </li>
        )}
      </ul>
      <details className="rounded-xl border border-line bg-surface px-4">
        <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium">
          {t("promotions.howItWorks")}
        </summary>
        <p className="pb-4 text-sm text-muted">{t("promotions.help")}</p>
      </details>
      {saved && (
        <p role="status" className="text-sm text-success-fg">
          {t("promotions.saved")}
        </p>
      )}
      {editing !== undefined && (
        <PromotionEditor
          key={editing.initial?.id ?? editing.type ?? "new"}
          initial={editing.initial}
          type={editing.type}
          onClose={() => {
            setEditing(undefined);
            void query.refetch();
          }}
          onSaved={() => {
            setEditing(undefined);
            setSaved(true);
          }}
        />
      )}
      <TextField
        label={t("promotions.search")}
        type="search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(1);
        }}
      />
      {query.isPending ? (
        <Skeleton className="h-40" />
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data.promotions.length ? (
        <EmptyState
          title={t(search ? "promotions.noMatch" : "promotions.empty")}
          description={search ? undefined : t("promotions.emptyHelp")}
        />
      ) : (
        <>
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {query.data.promotions.map((p) => (
              <li
                key={p.id}
                className="min-w-0 space-y-2 rounded-xl border border-line bg-surface p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h4 className="break-words font-semibold">{p.name}</h4>
                  <span className="rounded-full bg-sunken px-2 py-0.5 text-xs">
                    {t(`promotions.type.${promotionType(p)}`)}
                  </span>
                </div>
                <p className="break-all font-medium">{p.code}</p>
                <p>
                  {p.kind === "percent" ? percent(p.value) : formatMoney(p.value, "EUR", locale)}
                  {!p.active ? ` · ${t("inventory.inactive")}` : ""}
                </p>
                {(p.startsAt || p.endsAt) && (
                  <p className="text-sm text-muted">
                    {[p.startsAt, p.endsAt]
                      .map((value) => (value ? readableInstant(value, timeZone, locale) : "…"))
                      .join(" – ")}
                  </p>
                )}
                <p className="text-sm text-muted">
                  {t("promotions.usage", {
                    used: formatNumber(p.usedCount, locale),
                    limit:
                      p.usageLimit === null
                        ? t("promotions.unlimited")
                        : formatNumber(p.usageLimit, locale),
                  })}
                </p>
                {p.showOnline && <p className="text-sm">{t("promotions.onlineConfigured")}</p>}
                {p.timing &&
                  promotionTimingConditions(p.timing, timeZone, locale, p.kind).map((text) => (
                    <p key={text} className="text-sm text-muted">
                      {text}
                    </p>
                  ))}
                <Button
                  variant="secondary"
                  disabled={editing !== undefined}
                  className="max-w-full whitespace-normal! text-left [overflow-wrap:anywhere]"
                  onClick={() => {
                    setEditing({ initial: p });
                    setSaved(false);
                  }}
                >
                  {t("promotions.edit")}: {p.name}
                </Button>
              </li>
            ))}
          </ul>
          {(page > 1 || query.data.pagination.total > 20) && (
            <div className="flex items-center gap-3">
              <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
                {t("inventory.previous")}
              </Button>
              <span>{page}</span>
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
    </section>
  );
}

/** "lunes, 1 de diciembre de 2026, 10:00" in the salon's timezone and the reader's language. */
function readableInstant(instant: string, timeZone: string, locale: string) {
  return dateFormatter(locale, {
    dateStyle: "full",
    timeStyle: "short",
    timeZone,
  }).format(new Date(instant));
}

/** A short random suffix for a generated offer code. */
const codeSuffix = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) =>
    "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".charAt(byte % 32),
  ).join("");

const optionalCount = (value: string) =>
  value.trim() === "" ? null : /^\d+$/.test(value) ? Number(value) : Number.NaN;
const minuteInput = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const parseMinute = (value: string) =>
  /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)
    ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
    : Number.NaN;
function localInput(instant: string | null, timeZone: string) {
  if (!instant) return "";
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(instant));
  return `${localDateOf(instant, timeZone)}T${time}`;
}
type WindowForm = { weekdays: number[]; fromTime: string; beforeTime: string; value: string };
function PromotionEditor({
  initial: initialProp,
  type: typeProp,
  onClose,
  onSaved,
}: {
  initial: Promotion | null;
  type?: PromotionType;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t, timeZone, locale } = useI18n();
  const initial = useRef(initialProp).current;
  /** A preset shows its essential fields first; the rest stay under "More options". */
  const type = initial ? promotionType(initial) : typeProp;
  const preset = useRef(
    !initial && typeProp ? presetFor(typeProp, timeZone, t(`promotions.type.${typeProp}`)) : null,
  ).current;
  const publicationHelpId = useId();
  const online = useOnline();
  const queries = useQueryClient();
  const initialForm = {
    code: initial?.code ?? preset?.code ?? "",
    name: initial?.name ?? preset?.name ?? "",
    kind: initial?.kind ?? "percent",
    value: centsInput(initial?.value ?? 1000, locale),
    minimum: centsInput(initial?.minimumSpendCents ?? 0, locale),
    cap: initial?.maximumDiscountCents ? centsInput(initial.maximumDiscountCents, locale) : "",
    limit: initial?.usageLimit?.toString() ?? "",
    perClient: initial ? (initial.perClientLimit?.toString() ?? "") : "1",
    start: initial ? localInput(initial.startsAt, timeZone) : (preset?.start ?? ""),
    end: initial ? localInput(initial.endsAt, timeZone) : (preset?.end ?? ""),
    active: initial?.active ?? true,
    showOnline: initial?.showOnline ?? preset?.showOnline ?? false,
    kinds:
      initial?.eligibleKinds ??
      preset?.kinds ??
      (["service", "product", "custom"] as ("service" | "product" | "custom")[]),
    services: initial?.serviceIds ?? [],
    timed: initial ? Boolean(initial.timing) : Boolean(preset?.windows),
    windows: initial
      ? (
          initial.timing?.windows ??
          (initial.timing ? [{ ...initial.timing, value: initial.value }] : [])
        ).map((window): WindowForm => ({
          weekdays: window.weekdays,
          fromTime: minuteInput(window.startMinute),
          beforeTime: minuteInput(window.endMinute),
          value: centsInput(window.value, locale),
        }))
      : (preset?.windows?.map((window) => ({ ...window, value: centsInput(1000, locale) })) ?? []),
    leadHours: initial?.timing?.lastMinuteHours?.toString() ?? preset?.leadHours ?? "",
  };
  const [form, setForm] = useState(initialForm);
  const [invalid, setInvalid] = useState(false);
  const dirty = JSON.stringify(form) !== JSON.stringify(initialForm);
  const catalog = useQuery({
    queryKey: ["rewards", "promotion-services"],
    queryFn: () => api().admin.services.list(),
  });
  function instant(value: string, before: string | null) {
    if (!value) return null;
    if (before && value === localInput(before, timeZone)) return before;
    const [date, time] = value.split("T");
    if (!date || !time) throw new Error("Invalid local time");
    const iso = zonedInstant(date, time, timeZone);
    if (localInput(iso, timeZone) !== value) throw new Error("This local time does not exist");
    return iso;
  }
  let candidate: ReturnType<typeof promotionInputSchema.safeParse> | undefined;
  try {
    candidate = promotionInputSchema.safeParse({
      code: form.code,
      name: form.name,
      kind: form.kind,
      value: inputCents(form.value),
      minimumSpendCents: inputCents(form.minimum),
      maximumDiscountCents: form.cap.trim() ? inputCents(form.cap) : null,
      usageLimit: optionalCount(form.limit),
      perClientLimit: optionalCount(form.perClient),
      startsAt: instant(form.start, initial?.startsAt ?? null),
      endsAt: instant(form.end, initial?.endsAt ?? null),
      eligibleKinds: form.kinds,
      serviceIds: form.services,
      active: form.active,
      ...(form.showOnline || initial?.showOnline ? { showOnline: form.showOnline } : {}),
      version: initial?.version ?? null,
      ...(form.timed
        ? (() => {
            const windows = form.windows.map((window) => ({
              weekdays: [...window.weekdays].sort((a, b) => a - b),
              startMinute: parseMinute(window.fromTime),
              endMinute: window.beforeTime === "24:00" ? 1440 : parseMinute(window.beforeTime),
              value: inputCents(window.value),
            }));
            const first = windows[0];
            return {
              timing: {
                weekdays: first?.weekdays ?? [],
                startMinute: first?.startMinute ?? Number.NaN,
                endMinute: first?.endMinute ?? Number.NaN,
                lastMinuteHours: optionalCount(form.leadHours),
                windows,
              },
            };
          })()
        : {}),
    });
  } catch {
    /* The invalid draft remains visible until corrected. */
  }
  const [discard, setDiscard] = useState(false);
  const {
    mutation: save,
    uncertain,
    disabled,
  } = usePolicySubmission(
    candidate?.success ? candidate.data : null,
    async (packet) => {
      if (!packet) throw new Error("Review the promotion draft");
      return api().rewards.savePromotion(initial?.id ?? null, packet);
    },
    () => {
      void queries.invalidateQueries({ queryKey: ["rewards"] });
      onSaved();
    },
  );
  const dateHint = (value: string) => {
    if (!value) return undefined;
    try {
      const at = instant(value, null);
      return at ? readableInstant(at, timeZone, locale) : undefined;
    } catch {
      return undefined;
    }
  };
  const nameField = (
    <TextField
      label={t("promotions.name")}
      value={form.name}
      maxLength={100}
      onChange={(e) => setForm({ ...form, name: e.target.value })}
    />
  );
  const codeField = (
    <TextField
      label={t("promotions.code")}
      value={form.code}
      maxLength={40}
      autoComplete="off"
      onChange={(e) => setForm({ ...form, code: e.target.value })}
    />
  );
  const kindField = (
    <SelectField
      label={t("promotions.kind")}
      value={form.kind}
      options={[
        { value: "percent", label: t("promotions.percent") },
        { value: "fixed", label: t("promotions.fixed") },
      ]}
      onChange={(v) => setForm({ ...form, kind: v as typeof form.kind })}
    />
  );
  const valueField = (
    <TextField
      label={t("promotions.value")}
      inputMode="decimal"
      value={form.value}
      onChange={(e) => setForm({ ...form, value: e.target.value })}
    />
  );
  const minimumField = (
    <TextField
      label={t("promotions.minimum")}
      inputMode="decimal"
      value={form.minimum}
      onChange={(e) => setForm({ ...form, minimum: e.target.value })}
    />
  );
  const capField = (
    <TextField
      label={t("promotions.cap")}
      inputMode="decimal"
      value={form.cap}
      onChange={(e) => setForm({ ...form, cap: e.target.value })}
    />
  );
  const limitField = (
    <TextField
      label={t("promotions.limit")}
      inputMode="numeric"
      value={form.limit}
      onChange={(e) => setForm({ ...form, limit: e.target.value })}
    />
  );
  const perClientField = (
    <TextField
      label={t("promotions.perClient")}
      inputMode="numeric"
      value={form.perClient}
      onChange={(e) => setForm({ ...form, perClient: e.target.value })}
    />
  );
  const startField = (
    <TextField
      label={t("promotions.start")}
      type="datetime-local"
      value={form.start}
      lang={locale}
      hint={dateHint(form.start)}
      onChange={(e) => setForm({ ...form, start: e.target.value })}
    />
  );
  const endField = (
    <TextField
      label={t("promotions.end")}
      type="datetime-local"
      value={form.end}
      lang={locale}
      hint={dateHint(form.end)}
      onChange={(e) => setForm({ ...form, end: e.target.value })}
    />
  );
  const timedSection = (
    <fieldset className="space-y-3 rounded-xl border border-line p-4">
      <legend className="font-medium">{t("timedPromotions.enable")}</legend>
      <label className="flex min-h-11 items-center gap-3">
        <Checkbox
          className="size-6 shrink-0 accent-accent"
          checked={form.timed}
          onChange={(e) =>
            setForm({
              ...form,
              timed: e.target.checked,
              ...(e.target.checked
                ? {
                    kinds: ["service"],
                    windows: form.windows.length
                      ? form.windows
                      : [{ weekdays: [], fromTime: "", beforeTime: "", value: form.value }],
                  }
                : {}),
            })
          }
        />
        {t("timedPromotions.enable")}
      </label>
      <p className="text-sm text-muted">
        {t("timedPromotions.help")} ({timeZone})
      </p>
      {form.timed && (
        <>
          <h3 className="font-medium">{t("promotions.happyHours")}</h3>
          <p className="text-sm text-muted">{t("promotions.happyHours.help")}</p>
          {form.windows.map((window, index) => {
            const update = (next: Partial<WindowForm>) =>
              setForm({
                ...form,
                windows: form.windows.map((row, at) => (at === index ? { ...row, ...next } : row)),
              });
            return (
              <fieldset
                // windows are edited in place.
                key={index}
                className="space-y-3 rounded-lg border border-line p-3"
              >
                <legend className="px-1 font-medium">
                  {t("promotions.window", { number: index + 1 })}
                </legend>
                <div className="flex flex-wrap gap-x-4">
                  {[1, 2, 3, 4, 5, 6, 7].map((day) => (
                    <label key={day} className="flex min-h-11 items-center gap-2">
                      <Checkbox
                        className="size-6 shrink-0 accent-accent"
                        checked={window.weekdays.includes(day)}
                        onChange={(e) =>
                          update({
                            weekdays: e.target.checked
                              ? [...window.weekdays, day]
                              : window.weekdays.filter((value) => value !== day),
                          })
                        }
                      />
                      {promotionWeekday(day, locale)}
                    </label>
                  ))}
                </div>
                <div className="grid gap-4 sm:grid-cols-3">
                  <TextField
                    label={t("timedPromotions.from")}
                    type="time"
                    value={window.fromTime}
                    onChange={(e) => update({ fromTime: e.target.value })}
                  />
                  <TextField
                    label={t("timedPromotions.before")}
                    type="time"
                    disabled={window.beforeTime === "24:00"}
                    value={window.beforeTime === "24:00" ? "" : window.beforeTime}
                    onChange={(e) => update({ beforeTime: e.target.value })}
                  />
                  <TextField
                    label={`${t("promotions.windowDiscount")} (${form.kind === "percent" ? "%" : "€"})`}
                    inputMode="decimal"
                    value={window.value}
                    onChange={(e) => update({ value: e.target.value })}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <label className="flex min-h-11 items-center gap-3">
                    <Checkbox
                      className="size-6 shrink-0 accent-accent"
                      checked={window.beforeTime === "24:00"}
                      onChange={(e) => update({ beforeTime: e.target.checked ? "24:00" : "" })}
                    />
                    {t("timedPromotions.endOfDay")}
                  </label>
                  <Button
                    variant="ghost"
                    onClick={() =>
                      setForm({
                        ...form,
                        windows: [
                          ...form.windows,
                          ...[1, 2, 3, 4, 5, 6, 7]
                            .filter((day) => !form.windows.some((w) => w.weekdays.includes(day)))
                            .map((day) => ({ ...window, weekdays: [day] })),
                        ].slice(0, 21),
                      })
                    }
                  >
                    {t("promotions.windowCopy")}
                  </Button>
                  {form.windows.length > 1 && (
                    <Button
                      variant="ghost"
                      onClick={() =>
                        setForm({
                          ...form,
                          windows: form.windows.filter((_, at) => at !== index),
                        })
                      }
                    >
                      {t("promotions.windowRemove", { number: index + 1 })}
                    </Button>
                  )}
                </div>
              </fieldset>
            );
          })}
          {form.windows.length < 21 && (
            <Button
              variant="secondary"
              onClick={() =>
                setForm({
                  ...form,
                  windows: [
                    ...form.windows,
                    { weekdays: [], fromTime: "", beforeTime: "", value: form.value },
                  ],
                })
              }
            >
              {t("promotions.windowAdd")}
            </Button>
          )}
          <TextField
            label={t("timedPromotions.hours")}
            type="number"
            min={1}
            max={168}
            step={1}
            value={form.leadHours}
            onChange={(e) => setForm({ ...form, leadHours: e.target.value })}
          />
          <p className="text-sm text-muted">{t("timedPromotions.hoursHelp")}</p>
        </>
      )}
    </fieldset>
  );
  const scopeSection = (
    <fieldset>
      <legend className="font-medium">{t("promotions.scope")}</legend>
      <div className="flex flex-wrap gap-4">
        {(["service", "product", "custom"] as const).map((kind) => (
          <label key={kind} className="flex min-h-11 items-center gap-3">
            <Checkbox
              className="size-6 shrink-0 accent-accent"
              checked={form.kinds.includes(kind)}
              disabled={form.timed}
              onChange={(e) =>
                setForm({
                  ...form,
                  kinds: e.target.checked
                    ? [...form.kinds, kind]
                    : form.kinds.filter((k) => k !== kind),
                })
              }
            />
            {t(
              kind === "service"
                ? "promotions.services"
                : kind === "product"
                  ? "promotions.products"
                  : "promotions.custom",
            )}
          </label>
        ))}
      </div>
    </fieldset>
  );
  const servicesSection = (
    <fieldset className="space-y-2">
      <legend className="font-medium">{t("promotions.serviceScope")}</legend>
      {catalog.isPending ? (
        <Skeleton className="h-20" />
      ) : catalog.isError ? (
        <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
      ) : (
        <div className="grid max-h-56 gap-2 overflow-y-auto sm:grid-cols-2">
          {catalog.data.services.map((s) => (
            <label key={s.id} className="flex min-h-11 items-center gap-3">
              <Checkbox
                className="size-6 shrink-0 accent-accent"
                checked={form.services.includes(s.id)}
                onChange={(e) =>
                  setForm({
                    ...form,
                    services: e.target.checked
                      ? [...form.services, s.id]
                      : form.services.filter((id) => id !== s.id),
                  })
                }
              />
              {s.name}
              {!s.active ? ` · ${t("inventory.inactive")}` : ""}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
  const activeSection = (
    <label className="flex min-h-11 items-center gap-3">
      <Checkbox
        className="size-6 shrink-0 accent-accent"
        checked={form.active}
        onChange={(e) => setForm({ ...form, active: e.target.checked })}
      />
      {t("promotions.active")}
    </label>
  );
  const onlineSection = (
    <>
      <label className="flex min-h-11 items-center gap-3">
        <Checkbox
          className="size-6 shrink-0 accent-accent"
          checked={form.showOnline}
          aria-describedby={publicationHelpId}
          aria-invalid={
            invalid &&
            !candidate?.success &&
            candidate?.error.issues.some(({ path }) => path[0] === "showOnline")
          }
          onChange={(e) => setForm({ ...form, showOnline: e.target.checked })}
        />
        {t("promotions.showOnline")}
      </label>
      <p id={publicationHelpId} className="text-sm text-muted">
        {t("promotions.showOnlineHelp")}
      </p>
    </>
  );
  /** Essential fields per offer type; everything else sits under "More options". */
  const essentials: Record<PromotionType, string[]> = {
    flash: ["name", "kind", "value", "start", "end", "services"],
    happyHours: ["name", "kind", "value", "timed"],
    lastMinute: ["name", "kind", "value", "timed"],
    code: ["name", "code", "kind", "value", "minimum", "limit"],
  };
  const shown = (key: string) => !type || essentials[type].includes(key);
  const gridFields = [
    ["name", nameField],
    ["code", codeField],
    ["kind", kindField],
    ["value", valueField],
    ["minimum", minimumField],
    ["cap", capField],
    ["limit", limitField],
    ["perClient", perClientField],
    ["start", startField],
    ["end", endField],
  ] as const;
  const extras = (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        {gridFields
          .filter(([key]) => !shown(key))
          .map(([key, node]) => (
            <Fragment key={key}>{node}</Fragment>
          ))}
      </div>
      {!shown("timed") && timedSection}
      {scopeSection}
      {!shown("services") && servicesSection}
      {activeSection}
      {onlineSection}
    </>
  );
  return (
    <form
      aria-label={t(
        initial ? "promotions.edit" : type ? `promotions.type.${type}.create` : "promotions.new",
      )}
      className="space-y-4 rounded-xl border border-line bg-surface p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (uncertain) {
          save.mutate();
          return;
        }
        setInvalid(!candidate?.success);
        if (candidate?.success) save.mutate();
      }}
    >
      <UnsavedGuard dirty={dirty} />
      <fieldset disabled={disabled} className="space-y-4">
        {type && <p className="text-sm text-muted">{t(`promotions.type.${type}.help`)}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          {gridFields
            .filter(([key]) => shown(key))
            .map(([key, node]) => (
              <Fragment key={key}>{node}</Fragment>
            ))}
        </div>
        {type && shown("timed") && timedSection}
        {type && shown("services") && servicesSection}
        {type ? (
          <details className="rounded-xl border border-line px-4">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium">
              {t("promotions.moreOptions")}
            </summary>
            <div className="space-y-4 pb-4">{extras}</div>
          </details>
        ) : (
          <>
            {timedSection}
            {scopeSection}
            {servicesSection}
            {activeSection}
            {onlineSection}
          </>
        )}
      </fieldset>
      {uncertain && <p role="alert">{t("timing.uncertain")}</p>}
      {(invalid || save.isError) && <p role="alert">{t("loyalty.error")}</p>}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" disabled={!online || save.isPending}>
          {t(uncertain ? "timing.retry" : "promotions.save")}
        </Button>
        <Button
          variant="secondary"
          disabled={save.isPending}
          onClick={() => (dirty || uncertain ? setDiscard(true) : onClose())}
        >
          {t("promotions.reload")}
        </Button>
      </div>
      <ConfirmDialog
        open={discard}
        onOpenChange={setDiscard}
        destructive
        title={t("timing.discardTitle")}
        description={t(uncertain ? "timing.uncertain" : "timing.discardBody")}
        confirmLabel={t("promotions.reload")}
        cancelLabel={t("admin.cancel")}
        onConfirm={onClose}
      />
    </form>
  );
}

/** Defaults each hub card opens with. */
function presetFor(type: PromotionType, timeZone: string, name: string) {
  const now = Date.now();
  const local = (offsetDays: number) => {
    const at = new Date(now + offsetDays * 86_400_000).toISOString();
    return `${localDateOf(at, timeZone)}T${offsetDays === 0 ? "09:00" : "21:00"}`;
  };
  const allDays = [1, 2, 3, 4, 5, 6, 7];
  const prefix = { flash: "FLASH", happyHours: "HAPPY", lastMinute: "LAST", code: "PROMO" }[type];
  return {
    name: type === "code" ? "" : name,
    code: `${prefix}-${codeSuffix()}`,
    showOnline: type === "flash",
    kinds:
      type === "code"
        ? (["service", "product", "custom"] as ("service" | "product" | "custom")[])
        : (["service"] as ("service" | "product" | "custom")[]),
    start: type === "flash" ? local(0) : "",
    end: type === "flash" ? local(7) : "",
    windows:
      type === "happyHours"
        ? [{ weekdays: [1, 2, 3, 4, 5], fromTime: "10:00", beforeTime: "13:00" }]
        : type === "lastMinute"
          ? [{ weekdays: allDays, fromTime: "00:00", beforeTime: "24:00" }]
          : undefined,
    leadHours: type === "lastMinute" ? "24" : "",
  };
}
