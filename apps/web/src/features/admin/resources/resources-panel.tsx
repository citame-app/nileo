import {
  type AdminService,
  type Resource,
  resourceCreateSchema,
  resourceKindSchema,
  resourceUpdateSchema,
  type ServiceResources,
  serviceResourceInputSchema,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox, Radio } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { NativeSelect } from "~/components/ui/native-select";
import { Sheet } from "~/components/ui/sheet";
import { EmptyState, ErrorState, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { UnsavedGuard } from "../unsaved-guard";

const requirementsKey = (id: string) => ["admin", "resources", "service", id];
const resourceQuery = { queryKey: ["admin", "resources"], queryFn: () => api().resources.list() };
type DraftProps = { onDirty: (dirty: boolean) => void; onBusy: (busy: boolean) => void };
function useDraftStatus(dirty: boolean, busy: boolean, { onDirty, onBusy }: DraftProps) {
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
}
function useRefreshResources() {
  const queries = useQueryClient();
  return () => {
    for (const key of [
      ["admin", "resources"],
      ["admin", "calendar"],
      ["availability"],
      ["appointments"],
    ])
      void queries.invalidateQueries({ queryKey: key });
  };
}
/**
 * Rooms and equipment. `inline` (Team → Resources) lists them directly in the page; otherwise a
 * button opens them in a side sheet.
 */
export function ResourcesPanel({
  services,
  inline = false,
}: {
  services: Pick<AdminService, "id" | "name">[];
  inline?: boolean;
}) {
  const { t } = useI18n();
  const [sheetOpen, setOpen] = useState(false);
  const open = inline || sheetOpen;
  const [editing, setEditing] = useState<Resource | "new" | null>(null);
  const [serviceId, setServiceId] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const resources = useQuery({ ...resourceQuery, enabled: open });
  const selectId = useId();
  const leave = (action: () => void) => {
    if (busy) return;
    if (dirty) setDiscard(() => action);
    else action();
  };
  const close = () => {
    setOpen(false);
    setEditing(null);
    setServiceId("");
    setDirty(false);
  };
  const content = (
    <>
      <UnsavedGuard dirty={dirty} />
      <div className="space-y-6">
        <p className="rounded-lg border border-line bg-sunken p-3 text-sm text-muted">
          {t("resources.effect")}
        </p>
        {resources.isPending ? (
          <p role="status">{t("resources.loading")}</p>
        ) : resources.isError ? (
          <ErrorState error={resources.error} onRetry={() => void resources.refetch()} />
        ) : (
          resources.data &&
          (editing ? (
            <>
              <Button variant="ghost" disabled={busy} onClick={() => leave(() => setEditing(null))}>
                {t("resources.back")}
              </Button>
              <ResourceForm
                key={editing === "new" ? "new" : editing.id}
                initial={editing === "new" ? null : editing}
                onDirty={setDirty}
                onBusy={setBusy}
              />
            </>
          ) : (
            <>
              <Button
                onClick={() =>
                  leave(() => {
                    setServiceId("");
                    setEditing("new");
                  })
                }
              >
                {t("resources.new")}
              </Button>
              {resources.data.resources.length === 0 ? (
                <EmptyState title={t("resources.empty")} description={t("resources.emptyHelp")} />
              ) : (
                <ul className="divide-y divide-line rounded-xl border border-line">
                  {resources.data.resources.map((r) => (
                    <li
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-3 p-4"
                    >
                      <div className="min-w-0">
                        <p className="break-words font-medium">{r.name}</p>
                        <p className="text-sm text-muted">
                          {t(`resources.${r.kind}`)} · {r.capacity}{" "}
                          {!r.active && `· ${t("resources.inactive")}`}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        aria-label={t("resources.edit", { name: r.name })}
                        onClick={() =>
                          leave(() => {
                            setServiceId("");
                            setEditing(r);
                          })
                        }
                      >
                        {t("admin.edit")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <section className="space-y-4 border-t border-line pt-5">
                <label htmlFor={selectId} className="block font-medium">
                  {t("resources.service")}
                </label>
                <NativeSelect
                  id={selectId}
                  value={serviceId}
                  disabled={busy}
                  onChange={(e) => {
                    const id = e.target.value;
                    leave(() => setServiceId(id));
                  }}
                >
                  <option value="">{t("resources.choose")}</option>
                  {services.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </NativeSelect>
                {serviceId && (
                  <RequirementLoader
                    key={serviceId}
                    serviceId={serviceId}
                    resources={resources.data.resources}
                    onDirty={setDirty}
                    onBusy={setBusy}
                  />
                )}
              </section>
            </>
          ))
        )}
      </div>
    </>
  );
  return (
    <>
      {inline ? (
        <section aria-labelledby="resources-inline-title" className="space-y-3">
          <h2 id="resources-inline-title" className="text-heading">
            {t("resources.title")}
          </h2>
          <p className="text-sm text-muted">{t("resources.help")}</p>
          {content}
        </section>
      ) : (
        <>
          <Button variant="secondary" onClick={() => setOpen(true)}>
            {t("resources.title")}
          </Button>
          <Sheet
            open={open}
            onOpenChange={(next) => {
              if (!next) leave(close);
            }}
            title={t("resources.title")}
            description={t("resources.help")}
            size="lg"
          >
            {content}
          </Sheet>
        </>
      )}
      <ConfirmDialog
        open={discard !== null}
        onOpenChange={(next) => !next && setDiscard(null)}
        destructive
        title={t("resources.discard")}
        description={t("resources.discardBody")}
        confirmLabel={t("resources.leave")}
        cancelLabel={t("resources.keep")}
        onConfirm={() => {
          discard?.();
          setDirty(false);
          setDiscard(null);
        }}
      />
    </>
  );
}
const WEEK = [1, 2, 3, 4, 5, 6, 0] as const;
type DayHours = Record<number, string>;
/** "09:00-14:00, 16:00-20:00" per weekday; empty means closed that day. */
function hoursText(hours: Resource["weeklyHours"]): DayHours {
  return Object.fromEntries(
    WEEK.map((day) => [
      day,
      (hours ?? [])
        .filter((h) => h.weekday === day)
        .map((h) => `${h.startTime}-${h.endTime}`)
        .join(", "),
    ]),
  );
}
export function parseResourceHours(text: DayHours) {
  const ranges: { weekday: number; startTime: string; endTime: string }[] = [];
  for (const day of WEEK) {
    for (const part of (text[day] ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)) {
      const match = /^(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})$/.exec(part);
      if (!match) return null;
      const time = (h?: string, m?: string) => `${(h ?? "").padStart(2, "0")}:${m ?? ""}`;
      ranges.push({
        weekday: day,
        startTime: time(match[1], match[2]),
        endTime: time(match[3], match[4]),
      });
    }
  }
  return ranges;
}
const weekdayName = (locale: string, day: number) =>
  new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(2026, 2, 1 + day)),
  );
function ResourceForm({ initial, ...props }: { initial: Resource | null } & DraftProps) {
  const { t, locale } = useI18n();
  const online = useOnline();
  const refresh = useRefreshResources();
  const [base, setBase] = useState(initial);
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<Resource["kind"]>(initial?.kind ?? "room");
  const [capacity, setCapacity] = useState(String(initial?.capacity ?? 1));
  const [active, setActive] = useState(initial?.active ?? true);
  const [ownHours, setOwnHours] = useState(Boolean(initial?.weeklyHours));
  const [hours, setHours] = useState<DayHours>(() => hoursText(initial?.weeklyHours ?? null));
  const [invalid, setInvalid] = useState(false);
  const [saved, setSaved] = useState(false);
  const request = useRef({ signature: "", key: "" });
  const kindId = useId();
  const reset = (r: Resource) => {
    setBase(r);
    setName(r.name);
    setKind(r.kind);
    setCapacity(String(r.capacity));
    setActive(r.active);
    setOwnHours(Boolean(r.weeklyHours));
    setHours(hoursText(r.weeklyHours));
    setInvalid(false);
  };
  const weeklyHours = ownHours ? parseResourceHours(hours) : null;
  const save = useMutation({
    mutationFn: async () => {
      const fields = {
        name,
        kind,
        capacity: /^\d+$/.test(capacity) ? Number(capacity) : null,
        weeklyHours,
      };
      if (base)
        return api().resources.update(
          base.id,
          resourceUpdateSchema.parse({ ...fields, active, version: base.version }),
        );
      const signature = JSON.stringify(fields);
      if (request.current.signature !== signature)
        request.current = { signature, key: crypto.randomUUID() };
      return api().resources.create(
        resourceCreateSchema.parse({ ...fields, idempotencyKey: request.current.key }),
      );
    },
    onSuccess: (r) => {
      reset(r);
      setSaved(true);
      refresh();
    },
  });
  const reload = useMutation({
    mutationFn: () => api().resources.list(),
    onSuccess: (data) => {
      const current = data.resources.find((r) => r.id === base?.id);
      if (current) reset(current);
      save.reset();
      setSaved(false);
    },
  });
  const dirty =
    name !== (base?.name ?? "") ||
    kind !== (base?.kind ?? "room") ||
    capacity !== String(base?.capacity ?? 1) ||
    active !== (base?.active ?? true) ||
    ownHours !== Boolean(base?.weeklyHours) ||
    (ownHours && JSON.stringify(hours) !== JSON.stringify(hoursText(base?.weeklyHours ?? null)));
  const busy = save.isPending || reload.isPending;
  useDraftStatus(dirty, busy, props);
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        const valid =
          resourceUpdateSchema.safeParse({
            name,
            kind,
            capacity: /^\d+$/.test(capacity) ? Number(capacity) : null,
            weeklyHours,
            active,
            version: base?.version ?? 1,
          }).success &&
          (!ownHours || weeklyHours !== null);
        setInvalid(!valid);
        if (valid && !busy && online) save.mutate();
      }}
    >
      <TextField
        disabled={busy}
        label={t("resources.name")}
        maxLength={80}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div>
        <label htmlFor={kindId} className="mb-1.5 block text-sm font-medium">
          {t("resources.kind")}
        </label>
        <NativeSelect
          id={kindId}
          value={kind}
          disabled={busy}
          onChange={(e) => setKind(resourceKindSchema.parse(e.target.value))}
        >
          {resourceKindSchema.options.map((k) => (
            <option key={k} value={k}>
              {t(`resources.${k}`)}
            </option>
          ))}
        </NativeSelect>
      </div>
      <TextField
        disabled={busy}
        label={t("resources.capacity")}
        hint={t("resources.capacityHelp")}
        type="number"
        min={1}
        max={20}
        step={1}
        value={capacity}
        onChange={(e) => setCapacity(e.target.value)}
      />
      <fieldset className="space-y-2">
        <label className="flex min-h-11 items-start gap-3">
          <Checkbox
            className="mt-1 size-5 accent-accent"
            checked={ownHours}
            disabled={busy}
            onChange={(e) => setOwnHours(e.target.checked)}
          />
          <span>
            <span className="block font-medium">{t("resources.ownHours")}</span>
            <span className="block text-sm text-muted">{t("resources.ownHoursHelp")}</span>
          </span>
        </label>
        {ownHours &&
          WEEK.map((day) => (
            <TextField
              key={day}
              disabled={busy}
              label={weekdayName(locale, day)}
              placeholder={t("resources.hoursPlaceholder")}
              value={hours[day] ?? ""}
              onChange={(e) => setHours({ ...hours, [day]: e.target.value })}
            />
          ))}
      </fieldset>
      {base && (
        <label className="flex min-h-11 items-center gap-3">
          <Checkbox
            className="size-5 accent-accent"
            checked={active}
            disabled={busy}
            onChange={(e) => setActive(e.target.checked)}
          />
          {t("resources.active")}
        </label>
      )}
      {invalid && (
        <p role="alert" className="text-danger-fg">
          {t("resources.invalid")}
        </p>
      )}
      {save.isError && (
        <>
          <p role="alert" className="text-danger-fg">
            {t("resources.conflict")}
          </p>
          <ErrorState error={save.error} />
          <Button variant="secondary" disabled={!online || busy} onClick={() => reload.mutate()}>
            {t("resources.reload")}
          </Button>
        </>
      )}
      {reload.isError && <ErrorState error={reload.error} />}
      {saved && (
        <p role="status" className="text-success-fg">
          {t("resources.saved")}
        </p>
      )}
      <Button type="submit" loading={save.isPending} disabled={!online || reload.isPending}>
        {t("resources.save")}
      </Button>
    </form>
  );
}
function RequirementLoader({
  serviceId,
  ...props
}: { serviceId: string; resources: Resource[] } & DraftProps) {
  const { t } = useI18n();
  const result = useQuery({
    queryKey: requirementsKey(serviceId),
    queryFn: () => api().resources.requirements(serviceId),
  });
  if (result.isPending) return <p role="status">{t("resources.loading")}</p>;
  if (result.isError)
    return <ErrorState error={result.error} onRetry={() => void result.refetch()} />;
  return <RequirementForm initial={result.data} {...props} />;
}
function RequirementForm({
  initial,
  resources,
  ...props
}: { initial: ServiceResources; resources: Resource[] } & DraftProps) {
  const { t } = useI18n();
  const online = useOnline();
  const refresh = useRefreshResources();
  const queries = useQueryClient();
  const [base, setBase] = useState(initial);
  const modeId = useId();
  const [selectionMode, setSelectionMode] = useState(initial.selectionMode ?? "all");
  const valuesOf = (r: ServiceResources) =>
    Object.fromEntries(
      resources.map((pool) => [
        pool.id,
        String(r.requirements.find((v) => v.resourceId === pool.id)?.quantity ?? 0),
      ]),
    );
  const [values, setValues] = useState(() => valuesOf(initial));
  const [invalid, setInvalid] = useState(false);
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: (input: ReturnType<typeof serviceResourceInputSchema.parse>) =>
      api().resources.saveRequirements(base.serviceId, input),
    onSuccess: (r) => {
      queries.setQueryData(requirementsKey(r.serviceId), r);
      setBase(r);
      setSelectionMode(r.selectionMode ?? "all");
      setValues(valuesOf(r));
      setSaved(true);
      refresh();
    },
  });
  const reload = useMutation({
    mutationFn: async () => {
      const [requirements, pools] = await Promise.all([
        api().resources.requirements(base.serviceId),
        api().resources.list(),
      ]);
      return { requirements, pools };
    },
    onSuccess: ({ requirements: r, pools }) => {
      queries.setQueryData(resourceQuery.queryKey, pools);
      queries.setQueryData(requirementsKey(r.serviceId), r);
      setBase(r);
      setSelectionMode(r.selectionMode ?? "all");
      setValues(valuesOf(r));
      setInvalid(false);
      setSaved(false);
      save.reset();
    },
  });
  const busy = save.isPending || reload.isPending;
  const modeChanged = selectionMode !== (base.selectionMode ?? "all");
  const dirty =
    modeChanged ||
    resources.some(
      (r) =>
        (values[r.id] ?? "0") !==
        String(base.requirements.find((v) => v.resourceId === r.id)?.quantity ?? 0),
    );
  useEffect(() => {
    // A background refresh may finish after mounting from stale cache. Adopt it only
    // while untouched; concurrent updates must never erase an operator's draft.
    if (initial.version > base.version && !dirty && !busy) {
      setBase(initial);
      setSelectionMode(initial.selectionMode ?? "all");
      setValues(
        Object.fromEntries(
          resources.map((r) => [
            r.id,
            String(initial.requirements.find((v) => v.resourceId === r.id)?.quantity ?? 0),
          ]),
        ),
      );
    }
  }, [initial, base.version, dirty, busy, resources]);
  useDraftStatus(dirty, busy, props);
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(false);
        const quantities = resources.map((r) => ({
          resourceId: r.id,
          quantity:
            selectionMode === "one_of"
              ? Number(Number(values[r.id]) > 0)
              : /^\d+$/.test(values[r.id] ?? "0")
                ? Number(values[r.id] ?? "0")
                : -1,
        }));
        const validCapacity = quantities.every((q) => {
          const r = resources.find((r) => r.id === q.resourceId);
          return q.quantity >= 0 && r && q.quantity <= r.capacity && (q.quantity === 0 || r.active);
        });
        const input = serviceResourceInputSchema.safeParse({
          version: base.version,
          ...(modeChanged ? { selectionMode } : {}),
          requirements: quantities.filter((q) => q.quantity !== 0),
        });
        setInvalid(!validCapacity || !input.success);
        if (validCapacity && input.success && online && !busy) save.mutate(input.data);
      }}
    >
      <fieldset disabled={busy} className="space-y-1" aria-describedby={`${modeId}-help`}>
        <legend className="mb-1 text-sm font-medium">{t("resources.selectionMode")}</legend>
        {(["all", "one_of"] as const).map((mode) => (
          <label key={mode} className="flex min-h-12 cursor-pointer items-center gap-2 text-sm">
            <Radio
              name={modeId}
              value={mode}
              checked={selectionMode === mode}
              onChange={() => {
                setSelectionMode(mode);
                setInvalid(false);
              }}
              className="accent-current"
            />
            {t(mode === "all" ? "resources.useAll" : "resources.useOne")}
          </label>
        ))}
      </fieldset>
      <p id={`${modeId}-help`} className="text-sm text-muted">
        {t(selectionMode === "one_of" ? "resources.alternativesHelp" : "resources.zero")}
      </p>
      {selectionMode === "one_of" ? (
        <fieldset disabled={busy} className="space-y-1">
          <legend className="text-sm font-medium">{t("resources.eligible")}</legend>
          {resources.map((r) => {
            const checked = Number(values[r.id]) > 0;
            return (
              <label key={r.id} className="flex min-h-12 items-center gap-2 text-sm">
                <Checkbox
                  name="resource"
                  value={r.id}
                  checked={checked}
                  disabled={!r.active && !checked}
                  onChange={(e) => {
                    const value = e.target.checked ? "1" : "0";
                    setValues((previous) => ({ ...previous, [r.id]: value }));
                    setInvalid(false);
                  }}
                  className="accent-current"
                />
                {r.name}
                {!r.active && <span className="text-muted">({t("resources.inactive")})</span>}
              </label>
            );
          })}
        </fieldset>
      ) : (
        resources.map((r) => (
          <TextField
            key={r.id}
            disabled={busy}
            label={t("resources.quantity", { name: r.name })}
            hint={!r.active ? t("resources.inactive") : undefined}
            type="number"
            min={0}
            max={r.capacity}
            step={1}
            value={values[r.id] ?? "0"}
            onChange={(e) => setValues((v) => ({ ...v, [r.id]: e.target.value }))}
          />
        ))
      )}
      {invalid && (
        <p role="alert" className="text-danger-fg">
          {t("resources.requirementsInvalid")}
        </p>
      )}
      {save.isError && (
        <>
          <p role="alert" className="text-danger-fg">
            {t("resources.conflict")}
          </p>
          <ErrorState error={save.error} />
          <Button variant="secondary" disabled={!online || busy} onClick={() => reload.mutate()}>
            {t("resources.reload")}
          </Button>
        </>
      )}
      {reload.isError && <ErrorState error={reload.error} />}
      {saved && (
        <p role="status" className="text-success-fg">
          {t("resources.requirementsSaved")}
        </p>
      )}
      <Button type="submit" loading={save.isPending} disabled={!online || reload.isPending}>
        {t("resources.saveRequirements")}
      </Button>
    </form>
  );
}
