import type { CommerceMode } from "@sob/api-client";
import {
  type BenefitPlan,
  createBenefitPlanSchema,
  type PassPeriod,
  permissionsFor,
  type StaffAccessPreset,
  type UserRole,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { EmptyState, ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney, formatNumber } from "~/lib/format";
import { BenefitPlanPurchase } from "./benefit-plan-purchase";
import { CheckoutPanel } from "./checkout-panel";
import { invalidateCommerce } from "./invalidate";
import { centsInput, inputCents } from "./money";

type Props = {
  mode: CommerceMode;
  role: UserRole;
  accessPreset?: StaffAccessPreset | null;
  kind?: "package" | "membership";
  clientId?: string;
  /** Inside a client profile: the profile shows its own heading, so skip the title. */
  embedded?: boolean;
};
export function PassesView({ mode, role, accessPreset, kind, clientId, embedded }: Props) {
  const { t, locale } = useI18n();
  const [planSaved, setPlanSaved] = useState(false);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [managing, setManaging] = useState(false);
  const canManage = !clientId && mode === "admin" && permissionsFor(role, accessPreset).editCatalog;
  const passes = useQuery({
    queryKey: ["passes", mode, "list", page, search, kind, clientId],
    queryFn: () => api().passes.list(mode, page, search, kind, clientId),
    refetchOnMount: "always",
    refetchInterval: 30000,
  });
  const plans = useQuery({
    queryKey: ["passes", "catalog", managing && canManage],
    queryFn: () => api().passes.plans(managing && canManage),
  });
  const capabilities = useQuery({
    queryKey: ["commerce", mode, "capabilities"],
    queryFn: () => api().commerce.capabilities(mode),
  });
  const visiblePlans = (plans.data?.plans ?? []).filter((p) => !kind || p.kind === kind);
  const title = kind
    ? t(kind === "package" ? "pos.packages" : "pos.memberships")
    : t("passes.title");
  const unavailable = mode === "client" && !capabilities.data?.card && !capabilities.data?.bizum;
  if (selected)
    return (
      <div className="space-y-4">
        <Button variant="ghost" onClick={() => setSelected(null)}>
          {t("passes.back")}
        </Button>
        <PassDetail id={selected} mode={mode} role={role} />
      </div>
    );
  return (
    <section aria-label={title} className="space-y-5">
      {(!embedded || canManage) && (
        <div className="flex flex-wrap justify-between gap-3">
          <div>
            {!embedded && <h2 className="text-heading">{title}</h2>}
            <p className="text-muted">{t(kind ? `passes.lead.${kind}` : "passes.lead")}</p>
          </div>
          {canManage && (
            <Button
              variant="secondary"
              aria-expanded={managing}
              onClick={() => {
                setManaging(!managing);
                setPlanSaved(false);
              }}
            >
              {t(managing ? "passes.manageDone" : "passes.manage")}
            </Button>
          )}
        </div>
      )}
      {planSaved && (
        <p role="status" className="text-sm text-success-fg">
          {t("passes.planSaved")}
        </p>
      )}
      {managing && canManage && (
        <PlanManager plans={visiblePlans} kind={kind} onSaved={() => setPlanSaved(true)} />
      )}
      {unavailable && capabilities.isSuccess && (
        <p className="text-sm text-muted">{t("passes.unavailable")}</p>
      )}
      {(mode === "client" || !clientId) && !(managing && canManage) && (
        <>
          <h3 className="font-semibold">{t("passes.catalog")}</h3>
          {plans.isPending ? (
            <Skeleton className="h-24" />
          ) : plans.isError ? (
            <ErrorState error={plans.error} onRetry={() => void plans.refetch()} />
          ) : visiblePlans.filter((p) => p.active).length === 0 ? (
            <p className="text-sm text-muted">{t("passes.noPlans")}</p>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              {visiblePlans
                .filter((p) => p.active)
                .map((plan) => (
                  <BenefitPlanPurchase
                    key={plan.id}
                    plan={plan}
                    mode={mode}
                    disabled={unavailable || !capabilities.isSuccess}
                    automaticAvailable={capabilities.data?.recurring ?? false}
                    onCreated={setSelected}
                  />
                ))}
            </div>
          )}
        </>
      )}
      <TextField
        label={t(kind ? `passes.search.${kind}` : "passes.search")}
        type="search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(1);
        }}
      />
      {passes.isPending ? (
        <Skeleton className="h-40" />
      ) : passes.isError ? (
        <ErrorState error={passes.error} onRetry={() => void passes.refetch()} />
      ) : !passes.data.passes.length ? (
        <EmptyState
          title={t(search ? "passes.noMatch" : kind ? `passes.empty.${kind}` : "passes.empty")}
          description={
            search ? undefined : t(mode === "admin" ? "passes.emptyHelp.admin" : "passes.emptyHelp")
          }
        >
          {mode === "admin" && !search && (
            <Link
              to="/admin/commerce"
              search={{ view: "rewards" }}
              className="inline-flex min-h-11 items-center rounded-lg border border-line bg-surface px-4 text-sm font-medium hover:bg-sunken"
            >
              {t(kind === "membership" ? "passes.sellMembership" : "passes.sellPackage")}
            </Link>
          )}
        </EmptyState>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2">
          {passes.data.passes.map((pass) => (
            <li key={pass.id} className="space-y-3 rounded-xl border border-line bg-surface p-4">
              <h3 className="break-words font-semibold">{pass.name}</h3>
              {mode === "admin" && pass.clientName && (
                <Link
                  to="/admin/clients/$id"
                  params={{ id: pass.clientId }}
                  className="inline-flex min-h-11 items-center break-words text-accent-text underline"
                >
                  {pass.clientName}
                </Link>
              )}
              <p className="text-sm text-muted">
                {t(`passes.status.${pass.status}`)} · {formatMoney(pass.priceCents, "EUR", locale)}
              </p>
              {pass.periods[0] && <VisitCounts period={pass.periods[0]} mode={mode} />}
              <Button variant="secondary" onClick={() => setSelected(pass.id)}>
                {t("passes.view")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {passes.data && <Pages page={page} total={passes.data.pagination.total} onChange={setPage} />}
    </section>
  );
}
function Pages({
  page,
  total,
  onChange,
}: {
  page: number;
  total: number;
  onChange: (n: number) => void;
}) {
  const { t } = useI18n();
  if (page === 1 && total <= 20) return null;
  return (
    <div className="flex gap-3">
      <Button variant="secondary" disabled={page === 1} onClick={() => onChange(page - 1)}>
        {t("inventory.previous")}
      </Button>
      <span className="self-center">{page}</span>
      <Button variant="secondary" disabled={page * 20 >= total} onClick={() => onChange(page + 1)}>
        {t("inventory.next")}
      </Button>
    </div>
  );
}
function VisitCounts({ period, mode }: { period: PassPeriod; mode: CommerceMode }) {
  const { t } = useI18n();
  const perLine = period.lines.length > 1;
  const names = useQuery({
    queryKey: ["passes", "service-names", mode],
    queryFn: async () =>
      (mode === "admin" ? await api().admin.services.list() : await api().services()).services,
    enabled: perLine,
    staleTime: 300000,
  });
  const label = (ids: string[]) =>
    ids.map((id) => names.data?.find((s) => s.id === id)?.name ?? "…").join(", ");
  return (
    <>
      <p className="text-sm">
        {t("passes.visits", {
          available: period.availableUses,
          used: period.usedUses,
          held: period.heldUses,
        })}
      </p>
      {perLine && (
        <ul className="space-y-1 text-sm">
          {period.lines.map((line) => (
            <li key={line.serviceIds.join(",")}>
              {t("passes.lineVisits", {
                services: label(line.serviceIds),
                available: line.availableUses,
                uses: line.uses,
              })}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function PassDetail({ id, mode, role }: { id: string; mode: CommerceMode; role: UserRole }) {
  const { t, locale, timeZone } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [page, setPage] = useState(1);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [key] = useState(() => crypto.randomUUID());
  const pass = useQuery({
    queryKey: ["passes", mode, id],
    queryFn: () => api().passes.get(id, mode),
    refetchInterval: 30000,
    refetchOnMount: "always",
  });
  const periods = useQuery({
    queryKey: ["passes", mode, id, "periods", page],
    queryFn: () => api().passes.periods(id, mode, page),
    refetchInterval: 30000,
  });
  const renew = useMutation({
    mutationFn: () => api().passes.renew(id, key, mode),
    onSuccess: (r) => {
      setReceipt(r.checkout.id);
      void invalidateCommerce(queries);
    },
  });
  const cancel = useMutation({
    mutationFn: () => {
      if (!pass.data) throw new Error("No pass");
      return api().passes.cancel(id, { version: pass.data.version, reason: reason.trim() }, mode);
    },
    onSuccess: () => {
      setReason("");
      void invalidateCommerce(queries);
    },
  });
  const capabilities = useQuery({
    queryKey: ["commerce", mode, "capabilities"],
    queryFn: () => api().commerce.capabilities(mode),
  });
  if (pass.isPending) return <Skeleton className="h-64" />;
  if (pass.isError) return <ErrorState error={pass.error} onRetry={() => void pass.refetch()} />;
  const row = pass.data;
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone }).format(new Date(value));
  return (
    <section aria-label={t("passes.view")} className="space-y-5">
      <h2 className="text-heading">{row.name}</h2>
      {mode === "admin" && row.clientName && (
        <Link
          to="/admin/clients/$id"
          params={{ id: row.clientId }}
          className="inline-flex min-h-11 items-center break-words text-accent-text underline"
        >
          {row.clientName}
        </Link>
      )}
      {row.discountBasisPoints >= 10000 ? (
        <p>{t("passes.unlimitedSummary")}</p>
      ) : (
        row.discountBasisPoints > 0 && (
          <p>
            {t("passes.discounts", {
              discount: formatNumber(row.discountBasisPoints / 100, locale),
            })}
          </p>
        )
      )}
      {row.kind === "membership" && (
        <div className="space-y-3 rounded-xl border border-line p-4">
          <p className="text-sm text-muted">
            {t(
              row.cancelAtPeriodEnd
                ? "passes.cancelledHelp"
                : row.renewalMode === "automatic"
                  ? !capabilities.data?.recurring
                    ? "passes.recurringUnavailable"
                    : row.status === "pending"
                      ? "passes.setupCard"
                      : !row.autoPayReady
                        ? "passes.autoAttention"
                        : row.periods.some((period) => period.status === "pending")
                          ? "passes.autoInvoice"
                          : "passes.autoReady"
                  : "passes.manualHelp",
            )}
          </p>
          {!row.cancelAtPeriodEnd && ["active", "pending"].includes(row.status) && (
            <>
              {row.status === "active" && (
                <Button
                  disabled={
                    !online ||
                    renew.isPending ||
                    (mode === "client" && !capabilities.data?.card && !capabilities.data?.bizum)
                  }
                  onClick={() => renew.mutate()}
                >
                  {t("passes.renew")}
                </Button>
              )}
              <form
                className="grid gap-3 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  cancel.mutate();
                }}
              >
                <TextField
                  label={t("passes.reason")}
                  value={reason}
                  maxLength={300}
                  onChange={(e) => {
                    setReason(e.target.value);
                    cancel.reset();
                  }}
                />
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={!online || cancel.isPending || reason.trim().length < 3}
                >
                  {t("passes.cancel")}
                </Button>
              </form>
            </>
          )}
          {(renew.isError || cancel.isError) && <p role="alert">{t("passes.error")}</p>}
        </div>
      )}
      <h3 className="font-semibold">{t("passes.periods")}</h3>
      {periods.isPending ? (
        <Skeleton className="h-32" />
      ) : periods.isError ? (
        <ErrorState error={periods.error} onRetry={() => void periods.refetch()} />
      ) : (
        <>
          <ul className="grid gap-4 sm:grid-cols-2">
            {periods.data.periods.map((period) => (
              <li
                key={period.id}
                className="space-y-2 rounded-xl border border-line bg-surface p-4"
              >
                <h4 className="font-semibold">{t("passes.period", { index: period.index + 1 })}</h4>
                <p>{t(`passes.status.${period.status}`)}</p>
                <VisitCounts period={period} mode={mode} />
                <p className="text-sm">{t("passes.returned", { count: period.returnedUses })}</p>
                <p>
                  {t("passes.remaining", {
                    amount: formatMoney(period.remainingAllocationCents, "EUR", locale),
                  })}
                </p>
                {period.startsAt && (
                  <p className="text-sm">{t("passes.from", { date: date(period.startsAt) })}</p>
                )}
                <p className="text-sm">
                  {!period.startsAt
                    ? period.status === "pending"
                      ? t("passes.awaitingValidity")
                      : null
                    : period.endsAt
                      ? t("passes.until", { date: date(period.endsAt) })
                      : t("passes.noExpiry")}
                </p>
                <Button variant="secondary" onClick={() => setReceipt(period.checkoutId)}>
                  {t("passes.receipt")}
                </Button>
              </li>
            ))}
          </ul>
          <Pages page={page} total={periods.data.pagination.total} onChange={setPage} />
        </>
      )}
      {receipt && <CheckoutPanel id={receipt} mode={mode} role={role} />}
    </section>
  );
}
function PlanManager({
  plans,
  kind,
  onSaved,
}: {
  plans: BenefitPlan[];
  kind?: "package" | "membership";
  onSaved: () => void;
}) {
  const { t, locale } = useI18n();
  const [editing, setEditing] = useState<BenefitPlan | null | undefined>(undefined);
  return (
    <div className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <p className="text-sm text-muted">{t("passes.planHelp")}</p>
      <Button onClick={() => setEditing(null)}>{t("passes.newPlan")}</Button>
      <ul className="space-y-2">
        {plans.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <span className="font-medium">{p.name}</span>
              <span className="block text-sm text-muted">
                {[
                  formatMoney(p.priceCents, "EUR", locale),
                  planValidity(t, p),
                  !p.active ? t("inventory.inactive") : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
            <Button
              variant="ghost"
              className="max-w-full whitespace-normal text-left"
              onClick={() => setEditing(p)}
            >
              {t("passes.editPlan")}: {p.name}
            </Button>
          </li>
        ))}
      </ul>
      {editing !== undefined && (
        <PlanEditor
          key={editing?.id ?? "new"}
          plan={editing}
          initialKind={kind}
          onSaved={() => {
            setEditing(undefined);
            onSaved();
          }}
        />
      )}
    </div>
  );
}
function PlanEditor({
  plan,
  onSaved,
  initialKind,
}: {
  plan: BenefitPlan | null;
  onSaved: () => void;
  initialKind?: "package" | "membership";
}) {
  const { t, locale } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [name, setName] = useState(plan?.name ?? "");
  const [description, setDescription] = useState(plan?.description ?? "");
  const [kind, setKind] = useState<"package" | "membership">(
    plan?.kind ?? initialKind ?? "package",
  );
  const [price, setPrice] = useState(plan ? centsInput(plan.priceCents, locale) : "");
  const [uses, setUses] = useState(String(plan?.includedUses ?? 1));
  const [discount, setDiscount] = useState(String((plan?.discountBasisPoints ?? 0) / 100));
  const [unlimited, setUnlimited] = useState((plan?.discountBasisPoints ?? 0) >= 10000);
  const [tax, setTax] = useState(String((plan?.taxBasisPoints ?? 2100) / 100));
  const [days, setDays] = useState(plan?.validityDays ? String(plan.validityDays) : "");
  const [months, setMonths] = useState(String(plan?.periodMonths ?? 1));
  const [services, setServices] = useState<string[]>(plan?.serviceIds ?? []);
  const [perService, setPerService] = useState((plan?.lines.length ?? 0) > 1);
  const [lineUses, setLineUses] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (plan?.lines ?? []).flatMap((line) =>
        line.serviceIds.length === 1 ? [[line.serviceIds[0], String(line.uses)]] : [],
      ),
    ),
  );
  const [note, setNote] = useState(plan?.internalNote ?? "");
  const [active, setActive] = useState(plan?.active ?? true);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const catalog = useQuery({
    queryKey: ["passes", "services"],
    queryFn: () => api().admin.services.list(),
  });
  const save = useMutation({
    mutationFn: () => {
      // One line per service, or a single shared pool (no lines) for every selected service.
      const lines =
        kind === "package" && perService
          ? services.map((id) => ({ serviceIds: [id], uses: Number(lineUses[id] ?? 1) }))
          : [];
      const data = createBenefitPlanSchema.parse({
        name,
        description: description.trim() || null,
        internalNote: note.trim() || null,
        kind,
        priceCents: inputCents(price),
        includedUses: lines.length ? lines.reduce((n, l) => n + l.uses, 0) : Number(uses),
        lines,
        discountBasisPoints: kind === "package" ? 0 : unlimited ? 10000 : inputCents(discount),
        taxBasisPoints: inputCents(tax),
        serviceIds: services,
        validityDays: kind === "package" && days ? Number(days) : null,
        periodMonths: kind === "membership" ? Number(months) : null,
        active,
        idempotencyKey: key,
      });
      if (!plan) return api().passes.createPlan(data);
      const { kind: _, idempotencyKey: __, ...change } = data;
      return api().passes.updatePlan(plan.id, { ...change, version: plan.version });
    },
    onSuccess: () => {
      void invalidateCommerce(queries);
      onSaved();
    },
  });
  const change = () => {
    setKey(crypto.randomUUID());
    save.reset();
  };
  return (
    <form
      className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h3 className="font-semibold sm:col-span-2">
        {t(plan ? "passes.editPlan" : "passes.newPlan")}
      </h3>
      <TextField
        label={t("passes.name")}
        value={name}
        maxLength={160}
        required
        onChange={(e) => {
          setName(e.target.value);
          change();
        }}
      />
      <SelectField
        label={t("passes.kind")}
        value={kind}
        disabled={!!plan}
        options={[
          { value: "package", label: t("passes.package") },
          { value: "membership", label: t("passes.membership") },
        ]}
        onChange={(v) => {
          setKind(v as typeof kind);
          change();
        }}
      />
      <TextField
        label={t("passes.description")}
        value={description}
        maxLength={1000}
        onChange={(e) => {
          setDescription(e.target.value);
          change();
        }}
      />
      <TextField
        label={t("passes.price")}
        inputMode="decimal"
        value={price}
        required
        onChange={(e) => {
          setPrice(e.target.value);
          change();
        }}
      />
      {!(kind === "package" && perService) && (
        <TextField
          label={t("passes.uses")}
          type="number"
          min={kind === "package" ? 1 : 0}
          max={1000}
          value={uses}
          onChange={(e) => {
            setUses(e.target.value);
            change();
          }}
        />
      )}
      <SelectField
        label={t("passes.tax")}
        value={tax}
        options={[...new Set(["21", "10", "4", "0", tax])].map((value) => ({
          value,
          label: t("passes.taxRate", {
            rate: formatNumber(Number(value.replace(",", ".")), locale),
          }),
        }))}
        onChange={(value) => {
          setTax(value);
          change();
        }}
      />
      {kind === "package" ? (
        <TextField
          label={t("passes.days")}
          type="number"
          min={1}
          max={3650}
          value={days}
          onChange={(e) => {
            setDays(e.target.value);
            change();
          }}
        />
      ) : (
        <>
          <TextField
            label={t("passes.months")}
            type="number"
            min={1}
            max={12}
            value={months}
            onChange={(e) => {
              setMonths(e.target.value);
              change();
            }}
          />
          {!unlimited && (
            <TextField
              label={t("passes.discount")}
              inputMode="decimal"
              value={discount}
              onChange={(e) => {
                setDiscount(e.target.value);
                change();
              }}
            />
          )}
          <label className="flex min-h-11 items-start gap-3 sm:col-span-2">
            <Checkbox
              className="mt-1"
              checked={unlimited}
              onChange={(e) => {
                setUnlimited(e.target.checked);
                change();
              }}
            />
            <span>
              <span className="block font-medium">{t("passes.unlimited")}</span>
              <span className="block text-sm text-muted">{t("passes.unlimitedHint")}</span>
            </span>
          </label>
        </>
      )}
      <fieldset className="grid gap-2 sm:col-span-2 sm:grid-cols-2">
        <legend className="mb-2 font-medium">{t("passes.services")}</legend>
        {catalog.isPending ? (
          <Skeleton className="h-16" />
        ) : catalog.isError ? (
          <ErrorState error={catalog.error} onRetry={() => void catalog.refetch()} />
        ) : (
          catalog.data.services
            .filter((s) => s.currency === "EUR" && s.active)
            .map((s) => (
              <label
                key={s.id}
                className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3 has-[:checked]:border-accent"
              >
                <Checkbox
                  className="size-5"
                  checked={services.includes(s.id)}
                  onChange={(e) => {
                    setServices(
                      e.target.checked ? [...services, s.id] : services.filter((id) => id !== s.id),
                    );
                    change();
                  }}
                />
                {s.name}
              </label>
            ))
        )}
      </fieldset>
      {kind === "package" && (
        <fieldset className="space-y-2 sm:col-span-2">
          <label className="flex min-h-11 items-start gap-3">
            <Checkbox
              className="mt-1"
              checked={perService}
              onChange={(e) => {
                setPerService(e.target.checked);
                change();
              }}
            />
            <span>
              <span className="block font-medium">{t("passes.perService")}</span>
              <span className="block text-sm text-muted">{t("passes.perServiceHelp")}</span>
            </span>
          </label>
          {perService &&
            services.map((id) => (
              <TextField
                key={id}
                label={t("passes.serviceUses", {
                  service: catalog.data?.services.find((s) => s.id === id)?.name ?? "",
                })}
                type="number"
                min={1}
                max={1000}
                value={lineUses[id] ?? "1"}
                onChange={(e) => {
                  setLineUses({ ...lineUses, [id]: e.target.value });
                  change();
                }}
              />
            ))}
        </fieldset>
      )}
      <TextField
        className="sm:col-span-2"
        label={t("passes.internalNote")}
        hint={t("passes.internalNoteHelp")}
        value={note}
        maxLength={1000}
        onChange={(e) => {
          setNote(e.target.value);
          change();
        }}
      />
      <label className="flex min-h-11 items-center gap-3">
        <Checkbox
          checked={active}
          onChange={(e) => {
            setActive(e.target.checked);
            change();
          }}
        />
        {t("passes.active")}
      </label>
      {save.isError && (
        <p role="alert" className="text-danger-fg sm:col-span-2">
          {t("passes.error")}
        </p>
      )}
      <Button type="submit" disabled={!online || save.isPending || !services.length}>
        {t("passes.save")}
      </Button>
    </form>
  );
}

/** "Valid 180 days", "No expiry" or "Every 3 months", instead of the form's field labels. */
export function planValidity(
  t: ReturnType<typeof useI18n>["t"],
  plan: Pick<BenefitPlan, "kind" | "validityDays" | "periodMonths">,
) {
  if (plan.kind === "membership") return t("passes.everyMonths", { count: plan.periodMonths ?? 1 });
  return plan.validityDays
    ? t("passes.validDays", { count: plan.validityDays })
    : t("passes.noExpiryShort");
}
