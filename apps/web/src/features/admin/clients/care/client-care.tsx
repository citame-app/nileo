import { ApiError } from "@sob/api-client";
import {
  type Appointment,
  AVOID_IPL_BY_DEFAULT,
  BODY_MARK_KINDS,
  BODY_REGIONS,
  type BodyRegion,
  type BodyType,
  CARE_LIMITS,
  type CareProfile,
  type ClientCareResponse,
  HAIR_COLORS,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ComponentType,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Badge, type BadgeTone } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateWithYear } from "~/lib/format";
import { describeProblem } from "../../problems";
import { type BodyMesh, MARK_COLORS, regionCentre } from "./body-mesh";
import type { BodyPick, BodyViewerProps } from "./body-viewer";
import {
  type Due,
  type IplZone,
  iplZones,
  recommendations,
  treatmentHistory,
} from "./care-insights";
import { careKey, IplSheet, type MarkDraft, MarkSheet } from "./care-sheets";

const BodyViewer = lazy(() => import("./body-viewer"));

const DUE_TONES: Record<Due, BadgeTone> = {
  overdue: "danger",
  soon: "warning",
  later: "neutral",
  booked: "success",
};

type Editing =
  | { kind: "mark"; mark: MarkDraft; existing: boolean }
  | { kind: "ipl"; id: string; region: BodyRegion; performedOn: string; existing: boolean }
  | null;

export function ClientCare({
  clientId,
  appointments,
  timeZone,
  today,
  onDirtyChange,
  viewer: Viewer = BodyViewer,
}: {
  clientId: string;
  appointments: readonly Appointment[];
  timeZone: string;
  /** The salon's local date. */
  today: string;
  onDirtyChange: (dirty: boolean) => void;
  /** The 3D viewer (replaced in tests, which have no WebGL). */
  viewer?: ComponentType<BodyViewerProps>;
}) {
  const { t, locale } = useI18n();
  const query = useQuery({
    queryKey: careKey(clientId),
    queryFn: () => api().admin.clients.care(clientId),
    refetchOnMount: "always",
    refetchInterval: 30_000,
  });
  const [selected, setSelected] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [editing, setEditing] = useState<Editing>(null);
  const [focusRegion, setFocusRegion] = useState<BodyRegion | null>(null);
  const [sheetDirty, setSheetDirty] = useState(false);
  const [profileDirty, setProfileDirty] = useState(false);
  const mesh = useRef<BodyMesh | null>(null);
  useEffect(() => {
    onDirtyChange(sheetDirty || profileDirty);
  }, [sheetDirty, profileDirty, onDirtyChange]);
  const onMesh = useCallback((value: BodyMesh) => {
    mesh.current = value;
  }, []);
  const pointFor = useCallback((region: BodyRegion) => {
    const [x, y, z] = mesh.current ? regionCentre(mesh.current, region) : [0, 1, 0];
    return { x, y, z };
  }, []);
  const closeSheet = useCallback(() => {
    setEditing(null);
    setFocusRegion(null);
  }, []);
  const onIplRegion = useCallback((region: BodyRegion) => setFocusRegion(region), []);

  const data = query.data;
  const treatments = useMemo(
    () => treatmentHistory(appointments, timeZone, today),
    [appointments, timeZone, today],
  );
  const zones = useMemo(
    () => (data ? iplZones(data.sessions, data.marks, today) : []),
    [data, today],
  );
  const recommended = useMemo(() => recommendations(zones, treatments), [zones, treatments]);

  if (!data)
    return query.isPending ? (
      <Skeleton className="h-96" />
    ) : (
      <ErrorState error={query.error} onRetry={() => void query.refetch()} />
    );

  const date = (value: string) => formatDateWithYear(value, locale);
  const avoid = data.marks.filter((mark) => mark.avoidIpl);
  const regionLabel = (region: BodyRegion) => t(`care.region.${region}`);
  const startMark = (pick: BodyPick | { region: BodyRegion }) => {
    const point = "x" in pick ? { x: pick.x, y: pick.y, z: pick.z } : pointFor(pick.region);
    setPlacing(false);
    setEditing({
      kind: "mark",
      existing: false,
      mark: {
        id: crypto.randomUUID(),
        region: pick.region,
        ...point,
        kind: "mole",
        label: "",
        note: "",
        avoidIpl: AVOID_IPL_BY_DEFAULT.includes("mole"),
      },
    });
  };
  const openMark = (id: string) => {
    const mark = data.marks.find((item) => item.id === id);
    if (!mark) return;
    setSelected(id);
    setEditing({ kind: "mark", existing: true, mark: { ...mark } });
  };
  const startIpl = (region: BodyRegion) => {
    setFocusRegion(region);
    setEditing({
      kind: "ipl",
      id: crypto.randomUUID(),
      region,
      performedOn: today,
      existing: false,
    });
  };
  const byRegion = BODY_REGIONS.flatMap((region) => {
    const marks = data.marks.filter((mark) => mark.region === region);
    return marks.length ? [{ region, marks }] : [];
  });
  const counts = BODY_MARK_KINDS.map((kind) => ({
    kind,
    count: data.marks.filter((mark) => mark.kind === kind).length,
  }));

  return (
    <section className="care space-y-6" aria-labelledby="care-title">
      <div>
        <h3 id="care-title" className="text-heading">
          {t("care.title")}
        </h3>
        <p className="mt-1 max-w-2xl text-sm text-muted">{t("care.private")}</p>
      </div>

      {(data.profile.alerts.trim() || avoid.length > 0) && (
        <div role="note" className="care-alert">
          <p className="font-semibold">{t("care.precautions")}</p>
          {data.profile.alerts.trim() && (
            <p className="whitespace-pre-wrap break-words">{data.profile.alerts}</p>
          )}
          {avoid.length > 0 && (
            <div>
              <p>{t("care.avoidMarks", { count: avoid.length })}</p>
              <ul className="mt-1 flex flex-wrap gap-2">
                {avoid.map((mark) => (
                  <li key={mark.id}>
                    <button type="button" className="care-chip" onClick={() => openMark(mark.id)}>
                      <span
                        aria-hidden
                        className="size-2.5 rounded-full"
                        style={{ background: MARK_COLORS[mark.kind] }}
                      />
                      {mark.label} · {regionLabel(mark.region)}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="care-grid">
        <div className="care-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h4 className="font-semibold">{t("care.map")}</h4>
              <p className="text-sm text-muted">{t("care.mapHelp")}</p>
            </div>
            {data.canEdit && (
              <Button
                variant={placing ? "secondary" : "primary"}
                onClick={() => setPlacing((value) => !value)}
                aria-pressed={placing}
              >
                {placing ? t("care.cancelPlacing") : t("care.addMark")}
              </Button>
            )}
          </div>
          <BodyTypeSwitch clientId={clientId} care={data} />
          <Suspense fallback={<Skeleton className="h-[440px] sm:h-[540px]" />}>
            <Viewer
              bodyType={data.profile.bodyType}
              marks={data.marks}
              selectedId={selected}
              focusRegion={focusRegion}
              placing={placing && data.canEdit}
              onPick={startMark}
              onSelect={openMark}
              onMesh={onMesh}
            />
          </Suspense>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 text-sm" aria-label={t("care.legend")}>
            {counts.map(({ kind, count }) => (
              <li key={kind} className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden
                  className="size-3 rounded-full ring-2 ring-surface"
                  style={{ background: MARK_COLORS[kind] }}
                />
                {t(`care.kind.${kind}`)}
                <span className="text-muted">{count}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="care-card">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h4 className="font-semibold">{t("care.notes")}</h4>
            {data.canEdit && (
              <AddByRegion
                label={t("care.addFromList")}
                onPick={(region) => startMark({ region })}
              />
            )}
          </div>
          {byRegion.length ? (
            <ul className="space-y-4">
              {byRegion.map(({ region, marks }) => (
                <li key={region}>
                  <p className="text-sm font-semibold text-muted">{regionLabel(region)}</p>
                  <ul className="mt-1.5 space-y-1.5">
                    {marks.map((mark) => (
                      <li key={mark.id}>
                        <button
                          type="button"
                          aria-current={selected === mark.id ? "true" : undefined}
                          className="care-row"
                          onClick={() => openMark(mark.id)}
                          onMouseEnter={() => setSelected(mark.id)}
                          onFocus={() => setSelected(mark.id)}
                        >
                          <span
                            aria-hidden
                            className="mt-1 size-3 shrink-0 rounded-full"
                            style={{ background: MARK_COLORS[mark.kind] }}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="font-medium break-words [overflow-wrap:anywhere]">
                                {mark.label}
                              </span>
                              <span className="text-sm text-muted">
                                {t(`care.kind.${mark.kind}`)}
                              </span>
                              {mark.avoidIpl && <Badge tone="danger">{t("care.avoidBadge")}</Badge>}
                            </span>
                            {mark.note && (
                              <span className="mt-0.5 line-clamp-2 block text-sm text-muted">
                                {mark.note}
                              </span>
                            )}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">{t("care.notesEmpty")}</p>
          )}
        </div>
      </div>

      <div className="care-grid">
        <div className="care-card">
          <h4 className="font-semibold">{t("care.recommendations")}</h4>
          {recommended.length ? (
            <ul className="space-y-2">
              {recommended.map((item) =>
                item.kind === "ipl" ? (
                  <li key={`ipl-${item.zone.region}`}>
                    <button
                      type="button"
                      className="care-row"
                      disabled={!data.canEdit}
                      onClick={() => startIpl(item.zone.region)}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {t("care.rec.ipl", { region: regionLabel(item.zone.region) })}
                          </span>
                          <Badge tone={DUE_TONES[item.zone.due]}>
                            {t(`care.due.${item.zone.due}`)}
                          </Badge>
                          {item.zone.avoid > 0 && (
                            <Badge tone="danger">
                              {t("care.rec.avoid", { count: item.zone.avoid })}
                            </Badge>
                          )}
                        </span>
                        <span className="block text-sm text-muted">
                          {t("care.rec.iplDetail", {
                            count: item.zone.sessions,
                            date: date(item.zone.last.performedOn),
                            weeks: item.zone.intervalWeeks,
                          })}
                        </span>
                        <span className="block text-sm font-medium">
                          {t("care.rec.due", { date: date(item.zone.nextDue) })}
                        </span>
                      </span>
                    </button>
                  </li>
                ) : (
                  <li key={`treatment-${item.treatment.key}`} className="care-row">
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-medium break-words">{item.treatment.name}</span>
                        {item.treatment.due && (
                          <Badge tone={DUE_TONES[item.treatment.due]}>
                            {t(`care.due.${item.treatment.due}`)}
                          </Badge>
                        )}
                      </span>
                      <span className="block text-sm text-muted">
                        {t("care.rec.treatmentDetail", {
                          days: item.treatment.everyDays ?? 0,
                          date: date(item.treatment.last),
                        })}
                      </span>
                      <span className="block text-sm font-medium">
                        {item.treatment.booked
                          ? t("care.rec.bookedOn", { date: date(item.treatment.booked) })
                          : item.treatment.nextDue &&
                            t("care.rec.due", { date: date(item.treatment.nextDue) })}
                      </span>
                    </span>
                  </li>
                ),
              )}
            </ul>
          ) : (
            <p className="text-sm text-muted">{t("care.recommendationsEmpty")}</p>
          )}
        </div>
        <ProfileCard clientId={clientId} care={data} onDirtyChange={setProfileDirty} />
      </div>

      <IplCard
        care={data}
        zones={zones}
        date={date}
        onAdd={() => startIpl(zones[0]?.region ?? "underarm_left")}
        onAddZone={startIpl}
        onOpen={(id) => {
          const session = data.sessions.find((item) => item.id === id);
          if (!session) return;
          setFocusRegion(session.region);
          setEditing({
            kind: "ipl",
            id,
            region: session.region,
            performedOn: session.performedOn,
            existing: true,
          });
        }}
      />

      <div className="care-card">
        <div>
          <h4 className="font-semibold">{t("care.treatments")}</h4>
          <p className="text-sm text-muted">{t("care.treatmentsHelp")}</p>
        </div>
        {treatments.length ? (
          <div className="overflow-x-auto">
            <table className="care-table">
              <thead>
                <tr>
                  <th scope="col">{t("care.treatment")}</th>
                  <th scope="col">{t("care.visits")}</th>
                  <th scope="col">{t("care.firstVisit")}</th>
                  <th scope="col">{t("care.lastVisit")}</th>
                  <th scope="col">{t("care.frequency")}</th>
                  <th scope="col">{t("care.nextSuggested")}</th>
                </tr>
              </thead>
              <tbody>
                {treatments.map((row) => (
                  <tr key={row.key}>
                    <th scope="row">{row.name}</th>
                    <td>{row.visits}</td>
                    <td>{date(row.first)}</td>
                    <td>{date(row.last)}</td>
                    <td>{row.everyDays ? t("care.everyDays", { days: row.everyDays }) : "—"}</td>
                    <td>
                      {row.booked ? (
                        <Badge tone="success">{date(row.booked)}</Badge>
                      ) : row.nextDue && row.due ? (
                        <Badge tone={DUE_TONES[row.due]}>{date(row.nextDue)}</Badge>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted">{t("care.treatmentsEmpty")}</p>
        )}
      </div>

      {editing?.kind === "mark" && (
        <MarkSheet
          key={editing.mark.id}
          clientId={clientId}
          mark={data.marks.find((mark) => mark.id === editing.mark.id) ?? null}
          initial={editing.mark}
          canEdit={data.canEdit}
          onRegionChange={pointFor}
          onClosed={closeSheet}
          onDirtyChange={setSheetDirty}
        />
      )}
      {editing?.kind === "ipl" && (
        <IplSheet
          key={editing.id}
          clientId={clientId}
          session={data.sessions.find((session) => session.id === editing.id) ?? null}
          initial={editing}
          care={data}
          appointments={appointments}
          timeZone={timeZone}
          canEdit={data.canEdit}
          onRegionChange={onIplRegion}
          onClosed={closeSheet}
          onDirtyChange={setSheetDirty}
        />
      )}
    </section>
  );
}

function AddByRegion({ label, onPick }: { label: string; onPick: (region: BodyRegion) => void }) {
  const { t } = useI18n();
  return (
    <SelectField
      label={label}
      hideLabel
      value=""
      className="min-w-48"
      options={[
        { value: "", label, disabled: true },
        ...BODY_REGIONS.map((region) => ({ value: region, label: t(`care.region.${region}`) })),
      ]}
      onChange={(value) => {
        if (value) onPick(value as BodyRegion);
      }}
    />
  );
}

function useProfileSave(clientId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: Omit<CareProfile, "updatedAt"> & { expectedUpdatedAt: string | null }) =>
      api().admin.clients.saveCareProfile(clientId, input),
    onSuccess: (data) => queries.setQueryData(careKey(clientId), data),
    onError: () => void queries.invalidateQueries({ queryKey: careKey(clientId) }),
  });
}

function BodyTypeSwitch({ clientId, care }: { clientId: string; care: ClientCareResponse }) {
  const { t } = useI18n();
  const online = useOnline();
  const save = useProfileSave(clientId);
  const choose = (bodyType: BodyType) => {
    if (bodyType === care.profile.bodyType) return;
    const { updatedAt, ...profile } = care.profile;
    save.mutate({ ...profile, bodyType, expectedUpdatedAt: updatedAt });
  };
  return (
    <fieldset className="flex flex-wrap items-center gap-2">
      <legend className="sr-only">{t("care.body.label")}</legend>
      {(["female", "male"] as const).map((bodyType) => (
        <button
          key={bodyType}
          type="button"
          className="care-chip"
          aria-pressed={care.profile.bodyType === bodyType}
          disabled={!care.canEdit || !online || save.isPending}
          onClick={() => choose(bodyType)}
        >
          {t(`care.body.${bodyType}`)}
        </button>
      ))}
    </fieldset>
  );
}

const profileDraft = (profile: CareProfile) => ({
  fitzpatrick: profile.fitzpatrick ? String(profile.fitzpatrick) : "",
  hairColor: profile.hairColor ?? "",
  alerts: profile.alerts,
});

function ProfileCard({
  clientId,
  care,
  onDirtyChange,
}: {
  clientId: string;
  care: ClientCareResponse;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const [base, setBase] = useState(care.profile);
  const [draft, setDraft] = useState(() => profileDraft(care.profile));
  const dirty = JSON.stringify(draft) !== JSON.stringify(profileDraft(base));
  const changed = care.profile.updatedAt !== base.updatedAt;
  // Follow other people's saves while nothing is being edited here.
  useEffect(() => {
    if (changed && !dirty) {
      setBase(care.profile);
      setDraft(profileDraft(care.profile));
    }
  }, [changed, dirty, care.profile]);
  const stale = changed && dirty;
  const save = useProfileSave(clientId);
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);
  return (
    <form
      className="care-card"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(
          {
            bodyType: care.profile.bodyType,
            fitzpatrick: draft.fitzpatrick ? Number(draft.fitzpatrick) : null,
            hairColor: (draft.hairColor || null) as CareProfile["hairColor"],
            alerts: draft.alerts,
            expectedUpdatedAt: base.updatedAt,
          },
          {
            onSuccess: (data) => {
              setBase(data.profile);
              setDraft(profileDraft(data.profile));
              toast.success(t("care.profileSaved"));
            },
          },
        );
      }}
    >
      <div>
        <h4 className="font-semibold">{t("care.profile")}</h4>
        <p className="text-sm text-muted">{t("care.profileHelp")}</p>
      </div>
      <fieldset disabled={!care.canEdit} className="min-w-0 space-y-4">
        {stale && (
          <div
            role="alert"
            className="space-y-3 rounded-lg bg-warning-soft p-3 text-sm text-warning-fg"
          >
            <p>{t("care.changed")}</p>
            <Button
              variant="secondary"
              onClick={() => {
                setBase(care.profile);
                setDraft(profileDraft(care.profile));
                save.reset();
              }}
            >
              {t("care.loadCurrent")}
            </Button>
          </div>
        )}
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
          onChange={(value) => setDraft({ ...draft, fitzpatrick: value })}
        />
        <SelectField
          label={t("care.hair")}
          value={draft.hairColor}
          options={[
            { value: "", label: t("care.hair.none") },
            ...HAIR_COLORS.map((color) => ({ value: color, label: t(`care.hair.${color}`) })),
          ]}
          onChange={(value) => setDraft({ ...draft, hairColor: value })}
        />
        <TextAreaField
          label={t("care.alerts")}
          hint={t("care.alertsHelp")}
          value={draft.alerts}
          maxLength={CARE_LIMITS.alerts}
          onChange={(event) => setDraft({ ...draft, alerts: event.target.value })}
        />
        {save.error &&
          !(save.error instanceof ApiError && save.error.code === "version_conflict") && (
            <p role="alert" className="text-sm font-medium text-danger-fg">
              {t(describeProblem(save.error).messageKey)}
            </p>
          )}
        {care.canEdit && (
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={!dirty || !online || stale} loading={save.isPending}>
              {t("care.saveProfile")}
            </Button>
            {dirty && <span className="text-sm text-warning-fg">{t("admin.unsaved.badge")}</span>}
          </div>
        )}
      </fieldset>
    </form>
  );
}

function IplCard({
  care,
  zones,
  date,
  onAdd,
  onAddZone,
  onOpen,
}: {
  care: ClientCareResponse;
  zones: readonly IplZone[];
  date: (value: string) => string;
  onAdd: () => void;
  onAddZone: (region: BodyRegion) => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useI18n();
  const params = (session: ClientCareResponse["sessions"][number]) =>
    [
      session.filterNm && `${session.filterNm} nm`,
      session.fluence && `${String(session.fluence).replace(".", ",")} J/cm²`,
      session.pulseMs && `${String(session.pulseMs).replace(".", ",")} ms`,
      session.shots !== null && `${session.shots} ${t("care.ipl.shots").toLowerCase()}`,
    ]
      .filter(Boolean)
      .join(" · ") || "—";
  return (
    <div className="care-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 className="font-semibold">{t("care.ipl")}</h4>
          <p className="max-w-2xl text-sm text-muted">{t("care.iplHelp")}</p>
        </div>
        {care.canEdit && <Button onClick={onAdd}>{t("care.ipl.add")}</Button>}
      </div>
      {zones.length ? (
        <>
          <div className="overflow-x-auto">
            <table className="care-table">
              <thead>
                <tr>
                  <th scope="col">{t("care.ipl.zone")}</th>
                  <th scope="col">{t("care.ipl.sessions")}</th>
                  <th scope="col">{t("care.ipl.frequency")}</th>
                  <th scope="col">{t("care.ipl.last")}</th>
                  <th scope="col">{t("care.ipl.params")}</th>
                  <th scope="col">{t("care.ipl.next")}</th>
                </tr>
              </thead>
              <tbody>
                {zones.map((zone) => (
                  <tr key={zone.region}>
                    <th scope="row">
                      {care.canEdit ? (
                        <button
                          type="button"
                          className="text-left font-semibold text-accent-text hover:underline"
                          onClick={() => onAddZone(zone.region)}
                        >
                          {t(`care.region.${zone.region}`)}
                        </button>
                      ) : (
                        t(`care.region.${zone.region}`)
                      )}
                    </th>
                    <td>{zone.sessions}</td>
                    <td>
                      {zone.everyWeeks
                        ? t("care.ipl.everyWeeks", {
                            weeks: String(zone.everyWeeks).replace(".", ","),
                          })
                        : t("care.ipl.firstSession")}
                    </td>
                    <td>{date(zone.last.performedOn)}</td>
                    <td className="whitespace-nowrap">{params(zone.last)}</td>
                    <td>
                      <Badge tone={DUE_TONES[zone.due]}>{date(zone.nextDue)}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details className="group">
            <summary className="min-h-11 cursor-pointer py-2 font-medium">
              {t("care.ipl.history")} ({care.sessions.length})
            </summary>
            <ul className="mt-2 divide-y divide-line rounded-xl border border-line">
              {care.sessions.map((session) => (
                <li key={session.id}>
                  <button
                    type="button"
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-sunken"
                    onClick={() => onOpen(session.id)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">
                        {date(session.performedOn)} · {t(`care.region.${session.region}`)}
                      </span>
                      <span className="block text-sm text-muted">{params(session)}</span>
                    </span>
                    <span className="text-sm">{t(`care.reaction.${session.reaction}`)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </details>
        </>
      ) : (
        <p className="text-sm text-muted">{t("care.iplEmpty")}</p>
      )}
    </div>
  );
}
