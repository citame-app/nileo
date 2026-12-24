import { ApiError } from "@sob/api-client";
import {
  type Appointment,
  AVOID_IPL_BY_DEFAULT,
  BODY_MARK_KINDS,
  BODY_REGIONS,
  type BodyMark,
  type BodyMarkKind,
  type BodyRegion,
  bodyMarkInputSchema,
  CARE_LIMITS,
  type ClientCareResponse,
  HAIR_COLORS,
  IPL_DEFAULT_INTERVAL_WEEKS,
  IPL_REACTIONS,
  type IplReaction,
  type IplSession,
  iplSessionInputSchema,
} from "@sob/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear, localDateOf } from "~/lib/format";
import { describeProblem } from "../../problems";
import { MARK_COLORS } from "./body-mesh";
import { iplDefaults } from "./care-insights";

export const careKey = (clientId: string) => ["client-care", clientId] as const;

/** Saves through the API and keeps the cached record in step with the reply. */
function useCareWrite<T>(clientId: string, run: (input: T) => Promise<ClientCareResponse>) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (data) => queries.setQueryData(careKey(clientId), data),
    onError: () => void queries.invalidateQueries({ queryKey: careKey(clientId) }),
  });
}

function ProblemText({ error }: { error: unknown }) {
  const { t } = useI18n();
  if (!error || (error instanceof ApiError && error.code === "version_conflict")) return null;
  return (
    <p role="alert" className="text-sm font-medium text-danger-fg">
      {t(describeProblem(error).messageKey)}
    </p>
  );
}

function StaleNotice({ onLoad }: { onLoad: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="space-y-3 rounded-lg bg-warning-soft p-3 text-sm text-warning-fg">
      <p>{t("care.changed")}</p>
      <Button variant="secondary" onClick={onLoad}>
        {t("care.loadCurrent")}
      </Button>
    </div>
  );
}

export interface MarkDraft {
  id: string;
  region: BodyRegion;
  x: number;
  y: number;
  z: number;
  kind: BodyMarkKind;
  label: string;
  note: string;
  avoidIpl: boolean;
}

const draftOf = (mark: BodyMark): MarkDraft => ({
  id: mark.id,
  region: mark.region,
  x: mark.x,
  y: mark.y,
  z: mark.z,
  kind: mark.kind,
  label: mark.label,
  note: mark.note,
  avoidIpl: mark.avoidIpl,
});

/** A note on the body: new (`mark` null, placed at `draft`) or existing. */
export function MarkSheet({
  clientId,
  mark,
  initial,
  canEdit,
  onRegionChange,
  onClosed,
  onDirtyChange,
}: {
  clientId: string;
  /** The current saved note; null for a new one. */
  mark: BodyMark | null;
  initial: MarkDraft;
  canEdit: boolean;
  /** Moves a new note to another region (its point follows). */
  onRegionChange: (region: BodyRegion) => { x: number; y: number; z: number };
  onClosed: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const [base, setBase] = useState<BodyMark | null>(mark);
  const [draft, setDraft] = useState<MarkDraft>(initial);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const saved = base ? draftOf(base) : initial;
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved) || !base;
  // Also true when an earlier attempt to create this note reached the server.
  const stale = Boolean(mark && (!base || mark.updatedAt !== base.updatedAt));
  const missing = Boolean(base && !mark);
  const save = useCareWrite(clientId, () =>
    api().admin.clients.saveBodyMark(clientId, draft.id, {
      region: draft.region,
      x: draft.x,
      y: draft.y,
      z: draft.z,
      kind: draft.kind,
      label: draft.label,
      note: draft.note,
      avoidIpl: draft.avoidIpl,
      expectedUpdatedAt: base?.updatedAt ?? null,
    }),
  );
  const remove = useCareWrite(clientId, () => {
    if (!base) throw new Error("Nothing to remove");
    return api().admin.clients.removeBodyMark(clientId, base.id, base.updatedAt);
  });
  const busy = save.isPending || remove.isPending;
  useEffect(() => {
    if (!(dirty && canEdit) && !busy) return;
    onDirtyChange(true);
    return () => onDirtyChange(false);
  }, [dirty, busy, canEdit, onDirtyChange]);
  const valid = bodyMarkInputSchema.safeParse(draft).success;
  const set = (patch: Partial<MarkDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    save.reset();
  };
  const submit = () =>
    save.mutate(undefined, {
      onSuccess: () => {
        toast.success(t("care.mark.saved"));
        onClosed();
      },
    });
  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => {
          if (!open && !busy) onClosed();
        }}
        title={base ? t("care.mark.edit") : t("care.mark.new")}
        description={t("care.private")}
        footer={
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" disabled={busy} onClick={onClosed}>
              {t("admin.close")}
            </Button>
            {base && canEdit && (
              <Button
                variant="danger"
                disabled={!online || busy || stale || missing}
                onClick={() => setConfirmRemove(true)}
              >
                {t("care.mark.remove")}
              </Button>
            )}
            {canEdit && (
              <Button
                disabled={!online || busy || stale || missing || !valid || !dirty}
                loading={save.isPending}
                onClick={submit}
              >
                {t("care.mark.save")}
              </Button>
            )}
          </div>
        }
      >
        <fieldset disabled={!canEdit} className="min-w-0 space-y-5">
          {(stale || missing) && (
            <StaleNotice
              onLoad={() => {
                if (!mark) {
                  onClosed();
                  return;
                }
                setBase(mark);
                setDraft(draftOf(mark));
                save.reset();
              }}
            />
          )}
          <SelectField
            label={t("care.mark.region")}
            value={draft.region}
            options={BODY_REGIONS.map((region) => ({
              value: region,
              label: t(`care.region.${region}`),
            }))}
            onChange={(value) => {
              const region = value as BodyRegion;
              set({ region, ...(base ? {} : onRegionChange(region)) });
            }}
          />
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">{t("care.mark.kind")}</legend>
            <div className="flex flex-wrap gap-2">
              {BODY_MARK_KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={draft.kind === kind}
                  className="care-chip"
                  onClick={() =>
                    set({
                      kind,
                      // Follow the kind's usual precaution until someone sets it explicitly.
                      ...(draft.avoidIpl === AVOID_IPL_BY_DEFAULT.includes(draft.kind)
                        ? { avoidIpl: AVOID_IPL_BY_DEFAULT.includes(kind) }
                        : {}),
                    })
                  }
                >
                  <span
                    aria-hidden
                    className="size-3 rounded-full"
                    style={{ background: MARK_COLORS[kind] }}
                  />
                  {t(`care.kind.${kind}`)}
                </button>
              ))}
            </div>
          </fieldset>
          <TextField
            label={t("care.mark.label")}
            hint={t("care.mark.labelHelp")}
            value={draft.label}
            maxLength={CARE_LIMITS.label}
            required
            onChange={(event) => set({ label: event.target.value })}
          />
          <TextAreaField
            label={t("care.mark.note")}
            value={draft.note}
            maxLength={CARE_LIMITS.note}
            onChange={(event) => set({ note: event.target.value })}
          />
          <label className="flex items-start gap-3">
            <Checkbox
              className="mt-1 size-5 accent-[var(--accent)]"
              checked={draft.avoidIpl}
              onChange={(event) => set({ avoidIpl: event.target.checked })}
            />
            <span>
              <span className="block font-medium">{t("care.mark.avoid")}</span>
              <span className="block text-sm text-muted">{t("care.mark.avoidHelp")}</span>
            </span>
          </label>
          {!online && <p className="text-sm text-warning-fg">{t("care.offline")}</p>}
          <ProblemText error={save.error ?? remove.error} />
        </fieldset>
      </Sheet>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t("care.mark.removeTitle")}
        description={t("care.mark.removeBody")}
        confirmLabel={t("care.mark.remove")}
        cancelLabel={t("admin.cancel")}
        destructive
        pending={remove.isPending}
        onConfirm={() =>
          remove.mutate(undefined, {
            onSuccess: () => {
              toast.success(t("care.mark.removed"));
              onClosed();
            },
            onSettled: () => setConfirmRemove(false),
          })
        }
      />
    </>
  );
}

interface IplDraft {
  id: string;
  appointmentId: string;
  performedOn: string;
  region: BodyRegion;
  fitzpatrick: string;
  hairColor: string;
  filterNm: string;
  fluence: string;
  pulseMs: string;
  shots: string;
  reaction: IplReaction;
  nextWeeks: string;
  notes: string;
}

const text = (value: number | null) => (value === null ? "" : String(value).replace(".", ","));

const iplDraftOf = (session: IplSession): IplDraft => ({
  id: session.id,
  appointmentId: session.appointmentId ?? "",
  performedOn: session.performedOn,
  region: session.region,
  fitzpatrick: text(session.fitzpatrick),
  hairColor: session.hairColor ?? "",
  filterNm: text(session.filterNm),
  fluence: text(session.fluence),
  pulseMs: text(session.pulseMs),
  shots: text(session.shots),
  reaction: session.reaction,
  nextWeeks: text(session.nextWeeks),
  notes: session.notes,
});

/** "12,5" or "12.5"; empty is null; anything else is NaN. */
function parseNumber(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d+([.,]\d+)?$/.test(trimmed)) return Number.NaN;
  return Number(trimmed.replace(",", "."));
}

const NUMBER_LIMITS = {
  filterNm: [400, 1200, true],
  fluence: [0.1, 60, false],
  pulseMs: [0.1, 200, false],
  shots: [0, 20000, true],
  nextWeeks: [1, 52, true],
} as const;

export function IplSheet({
  clientId,
  session,
  initial,
  care,
  appointments,
  timeZone,
  canEdit,
  onRegionChange,
  onClosed,
  onDirtyChange,
}: {
  clientId: string;
  session: IplSession | null;
  initial: { id: string; region: BodyRegion; performedOn: string };
  care: ClientCareResponse;
  appointments: readonly Appointment[];
  timeZone: string;
  canEdit: boolean;
  onRegionChange: (region: BodyRegion) => void;
  onClosed: () => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const fresh = (region: BodyRegion, performedOn: string): IplDraft => {
    const previous = iplDefaults(care.sessions, region);
    return {
      id: initial.id,
      appointmentId:
        appointments.find(
          (visit) =>
            visit.status !== "cancelled" && localDateOf(visit.startsAt, timeZone) === performedOn,
        )?.id ?? "",
      performedOn,
      region,
      fitzpatrick: text(care.profile.fitzpatrick),
      hairColor: care.profile.hairColor ?? "",
      filterNm: text(previous?.filterNm ?? null),
      fluence: text(previous?.fluence ?? null),
      pulseMs: text(previous?.pulseMs ?? null),
      shots: "",
      reaction: "none",
      nextWeeks: text(previous?.nextWeeks ?? null),
      notes: "",
    };
  };
  const [base, setBase] = useState<IplSession | null>(session);
  const [start] = useState(() =>
    session ? iplDraftOf(session) : fresh(initial.region, initial.performedOn),
  );
  const [draft, setDraft] = useState<IplDraft>(start);
  const [touched, setTouched] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const saved = base ? iplDraftOf(base) : start;
  const dirty = !base || JSON.stringify(draft) !== JSON.stringify(saved);
  const stale = Boolean(session && (!base || session.updatedAt !== base.updatedAt));
  const missing = Boolean(base && !session);
  const numbers = Object.fromEntries(
    (Object.keys(NUMBER_LIMITS) as (keyof typeof NUMBER_LIMITS)[]).map((key) => [
      key,
      parseNumber(draft[key]),
    ]),
  ) as Record<keyof typeof NUMBER_LIMITS, number | null>;
  const numberError = (key: keyof typeof NUMBER_LIMITS) => {
    const value = numbers[key];
    const [min, max, integer] = NUMBER_LIMITS[key];
    if (value === null) return undefined;
    if (Number.isNaN(value) || value < min || value > max || (integer && !Number.isInteger(value)))
      return t("care.number", { min: String(min).replace(".", ","), max });
    return undefined;
  };
  const input = {
    appointmentId: draft.appointmentId || null,
    performedOn: draft.performedOn,
    region: draft.region,
    fitzpatrick: draft.fitzpatrick ? Number(draft.fitzpatrick) : null,
    hairColor: (draft.hairColor || null) as IplSession["hairColor"],
    filterNm: numbers.filterNm,
    fluence: numbers.fluence,
    pulseMs: numbers.pulseMs,
    shots: numbers.shots,
    reaction: draft.reaction,
    nextWeeks: numbers.nextWeeks,
    notes: draft.notes,
  };
  const valid = iplSessionInputSchema.safeParse(input).success;
  const save = useCareWrite(clientId, () =>
    api().admin.clients.saveIplSession(clientId, draft.id, {
      ...input,
      expectedUpdatedAt: base?.updatedAt ?? null,
    }),
  );
  const remove = useCareWrite(clientId, () => {
    if (!base) throw new Error("Nothing to remove");
    return api().admin.clients.removeIplSession(clientId, base.id, base.updatedAt);
  });
  const busy = save.isPending || remove.isPending;
  useEffect(() => {
    if (!(dirty && canEdit) && !busy) return;
    onDirtyChange(true);
    return () => onDirtyChange(false);
  }, [dirty, busy, canEdit, onDirtyChange]);
  useEffect(() => onRegionChange(draft.region), [draft.region, onRegionChange]);
  const set = (patch: Partial<IplDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setTouched(true);
    save.reset();
  };
  const avoid = care.marks.filter((mark) => mark.region === draft.region && mark.avoidIpl);
  const prefilled = !base && !touched && Boolean(iplDefaults(care.sessions, draft.region));
  const nearby = appointments
    .filter((visit) => visit.status !== "cancelled")
    .sort((a, b) => b.startsAt.localeCompare(a.startsAt))
    .slice(0, 30);
  const field = (key: keyof typeof NUMBER_LIMITS, label: string, hint?: string) => (
    <TextField
      label={label}
      hint={hint}
      inputMode="decimal"
      value={draft[key]}
      error={numberError(key)}
      onChange={(event) => set({ [key]: event.target.value })}
    />
  );
  return (
    <>
      <Sheet
        open
        size="lg"
        onOpenChange={(open) => {
          if (!open && !busy) onClosed();
        }}
        title={base ? t("care.ipl.edit") : t("care.ipl.new")}
        description={t("care.private")}
        footer={
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" disabled={busy} onClick={onClosed}>
              {t("admin.close")}
            </Button>
            {base && canEdit && (
              <Button
                variant="danger"
                disabled={!online || busy || stale || missing}
                onClick={() => setConfirmRemove(true)}
              >
                {t("care.ipl.remove")}
              </Button>
            )}
            {canEdit && (
              <Button
                disabled={!online || busy || stale || missing || !valid || !dirty}
                loading={save.isPending}
                onClick={() =>
                  save.mutate(undefined, {
                    onSuccess: () => {
                      toast.success(t("care.ipl.saved"));
                      onClosed();
                    },
                  })
                }
              >
                {t("care.ipl.save")}
              </Button>
            )}
          </div>
        }
      >
        <fieldset disabled={!canEdit} className="min-w-0 space-y-5">
          {(stale || missing) && (
            <StaleNotice
              onLoad={() => {
                if (!session) {
                  onClosed();
                  return;
                }
                setBase(session);
                setDraft(iplDraftOf(session));
                save.reset();
              }}
            />
          )}
          {avoid.length > 0 && (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft p-3 text-sm font-medium text-danger-fg"
            >
              {t("care.ipl.avoidWarning", {
                count: avoid.length,
                labels: avoid.map((mark) => mark.label).join(", "),
              })}
            </p>
          )}
          {Number(draft.fitzpatrick) >= 5 && (
            <p className="rounded-lg bg-warning-soft p-3 text-sm text-warning-fg">
              {t("care.ipl.darkSkin")}
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField
              label={t("care.ipl.date")}
              type="date"
              value={draft.performedOn}
              required
              onChange={(event) => set({ performedOn: event.target.value })}
            />
            <SelectField
              label={t("care.ipl.zone")}
              value={draft.region}
              options={BODY_REGIONS.map((region) => ({
                value: region,
                label: t(`care.region.${region}`),
              }))}
              onChange={(value) => {
                const region = value as BodyRegion;
                if (base || touched) set({ region });
                else setDraft(fresh(region, draft.performedOn));
              }}
            />
            <SelectField
              className="sm:col-span-2"
              label={t("care.ipl.appointment")}
              value={draft.appointmentId}
              options={[
                { value: "", label: t("care.ipl.noAppointment") },
                ...nearby.map((visit) => ({
                  value: visit.id,
                  label: `${formatDateWithYear(localDateOf(visit.startsAt, timeZone), locale)} · ${visit.services
                    .map((service) => service.name)
                    .join(", ")}`,
                })),
              ]}
              onChange={(value) => set({ appointmentId: value })}
            />
            <SelectField
              label={t("care.fitzpatrick")}
              value={draft.fitzpatrick}
              options={[
                { value: "", label: t("care.fitzpatrick.none") },
                ...([1, 2, 3, 4, 5, 6] as const).map((value) => ({
                  value: String(value),
                  label: t(`care.fitzpatrick.${value}`),
                })),
              ]}
              onChange={(value) => set({ fitzpatrick: value })}
            />
            <SelectField
              label={t("care.hair")}
              value={draft.hairColor}
              options={[
                { value: "", label: t("care.hair.none") },
                ...HAIR_COLORS.map((color) => ({ value: color, label: t(`care.hair.${color}`) })),
              ]}
              onChange={(value) => set({ hairColor: value })}
            />
          </div>
          <fieldset className="space-y-3 rounded-xl border border-line p-4">
            <legend className="px-1 text-sm font-semibold">{t("care.ipl.params")}</legend>
            {prefilled && <p className="text-sm text-muted">{t("care.ipl.prefilled")}</p>}
            <div className="grid gap-4 sm:grid-cols-2">
              {field("filterNm", t("care.ipl.filter"))}
              {field("fluence", t("care.ipl.fluence"))}
              {field("pulseMs", t("care.ipl.pulse"))}
              {field("shots", t("care.ipl.shots"))}
            </div>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2">
            <SelectField
              label={t("care.ipl.reaction")}
              value={draft.reaction}
              options={IPL_REACTIONS.map((reaction) => ({
                value: reaction,
                label: t(`care.reaction.${reaction}`),
              }))}
              onChange={(value) => set({ reaction: value as IplReaction })}
            />
            {field(
              "nextWeeks",
              t("care.ipl.nextWeeks"),
              t("care.ipl.nextWeeksHelp", { weeks: IPL_DEFAULT_INTERVAL_WEEKS[draft.region] }),
            )}
          </div>
          <TextAreaField
            label={t("care.ipl.notes")}
            value={draft.notes}
            maxLength={CARE_LIMITS.note}
            onChange={(event) => set({ notes: event.target.value })}
          />
          {!online && <p className="text-sm text-warning-fg">{t("care.offline")}</p>}
          <ProblemText error={save.error ?? remove.error} />
        </fieldset>
      </Sheet>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t("care.ipl.removeTitle")}
        description={t("care.ipl.removeBody")}
        confirmLabel={t("care.ipl.remove")}
        cancelLabel={t("admin.cancel")}
        destructive
        pending={remove.isPending}
        onConfirm={() =>
          remove.mutate(undefined, {
            onSuccess: () => {
              toast.success(t("care.ipl.removed"));
              onClosed();
            },
            onSettled: () => setConfirmRemove(false),
          })
        }
      />
    </>
  );
}
