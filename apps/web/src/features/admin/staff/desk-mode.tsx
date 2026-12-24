import { deskTeamKey } from "@sob/api-client";
import { type DeskTeam, deskPinSchema, deskSettingsSchema } from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/** Front-desk mode: the owner turns it on and sets the idle minutes; managers give out PINs. */
export function DeskMode({ owner }: { owner: boolean }) {
  const { t } = useI18n();
  const team = useQuery({
    queryKey: deskTeamKey,
    queryFn: ({ signal }) => api().desk.team(signal),
  });
  if (team.isError) return <ErrorState error={team.error} onRetry={() => void team.refetch()} />;
  if (!team.data) return <Skeleton className="h-48" />;
  return (
    <div className="max-w-2xl space-y-6">
      <p className="text-sm text-muted">{t("desk.lead")}</p>
      <DeskSettingsForm key={JSON.stringify(team.data)} team={team.data} owner={owner} />
      <DeskPins team={team.data} />
    </div>
  );
}

function DeskSettingsForm({ team, owner }: { team: DeskTeam; owner: boolean }) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queries = useQueryClient();
  const [enabled, setEnabled] = useState(team.enabled);
  const [minutes, setMinutes] = useState(String(team.idleMinutes));
  const [invalid, setInvalid] = useState(false);
  const save = useMutation({
    mutationFn: (input: { enabled: boolean; idleMinutes: number }) => api().desk.save(input),
    onSuccess: (saved) => {
      queries.setQueryData(deskTeamKey, saved);
      toast.success(t("desk.saved"));
    },
  });
  return (
    <form
      className="space-y-4 rounded-xl border border-line bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = deskSettingsSchema.safeParse({
          enabled,
          idleMinutes: /^\d+$/.test(minutes.trim()) ? Number(minutes) : Number.NaN,
        });
        setInvalid(!parsed.success);
        if (parsed.success) save.mutate(parsed.data);
      }}
    >
      <fieldset className="space-y-4" disabled={!owner || save.isPending}>
        <legend className="sr-only">{t("desk.title")}</legend>
        <label className="flex min-h-11 items-center gap-3">
          <Checkbox
            className="size-5 accent-accent"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          {t("desk.enabled")}
        </label>
        <TextField
          className="w-56"
          label={t("desk.idle")}
          inputMode="numeric"
          value={minutes}
          onChange={(event) => {
            setMinutes(event.target.value);
            setInvalid(false);
          }}
          error={invalid ? t("desk.idleError") : undefined}
        />
      </fieldset>
      {owner ? (
        <Button type="submit" loading={save.isPending} disabled={!online}>
          {t("desk.save")}
        </Button>
      ) : (
        <p className="text-sm text-muted">{t("desk.ownerOnly")}</p>
      )}
      {save.isError && <ErrorState error={save.error} />}
    </form>
  );
}

function DeskPins({ team }: { team: DeskTeam }) {
  const { t } = useI18n();
  return (
    <section aria-labelledby="desk-pins" className="space-y-3">
      <h2 id="desk-pins" className="text-heading">
        {t("desk.people")}
      </h2>
      <p className="text-sm text-muted">{t("desk.peopleLead")}</p>
      <ul className="space-y-2">
        {team.members.map((member) => (
          <li key={member.staffId}>
            <PinRow member={member} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function PinRow({ member }: { member: DeskTeam["members"][number] }) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queries = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [pin, setPin] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const reveal = useMutation({
    mutationFn: () => api().desk.revealPin(member.staffId),
    onSuccess: ({ pin }) => setShown(pin),
  });
  const change = useMutation({
    mutationFn: (next: string | undefined) => api().desk.setPin(member.staffId, next),
    onSuccess: (saved) => {
      queries.setQueryData(deskTeamKey, saved);
      setEditing(false);
      setPin("");
      setShown(null);
      toast.success(t("desk.pinSaved"));
    },
  });
  return (
    <div className="space-y-3 rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-medium">{member.displayName}</p>
          <p className="text-sm text-muted">
            {!member.hasAccount ? (
              t("desk.noAccount")
            ) : shown ? (
              <span className="font-mono text-base tracking-[0.3em] text-text">{shown}</span>
            ) : (
              t("desk.hasPin")
            )}
          </p>
        </div>
        {!editing && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              disabled={!online}
              loading={reveal.isPending}
              onClick={() => (shown ? setShown(null) : reveal.mutate())}
            >
              {t(shown ? "desk.hidePin" : "desk.showPin")}
            </Button>
            <Button variant="secondary" disabled={!online} onClick={() => setEditing(true)}>
              {t("desk.changePin")}
            </Button>
            <Button
              variant="ghost"
              disabled={!online}
              loading={change.isPending && change.variables === undefined}
              onClick={() => change.mutate(undefined)}
            >
              {t("desk.newPin")}
            </Button>
          </div>
        )}
      </div>
      {editing && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const ok = deskPinSchema.safeParse(pin).success;
            setInvalid(!ok);
            if (ok) change.mutate(pin);
          }}
        >
          <TextField
            className="w-44"
            label={t("desk.pin", { name: member.displayName })}
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={pin}
            onChange={(event) => {
              setPin(event.target.value.replace(/\D/g, ""));
              setInvalid(false);
            }}
            error={invalid ? t("desk.pinError") : undefined}
          />
          <Button type="submit" loading={change.isPending} disabled={!online}>
            {t("desk.save")}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              setEditing(false);
              setPin("");
            }}
          >
            {t("admin.cancel")}
          </Button>
        </form>
      )}
      {reveal.isError && <ErrorState error={reveal.error} />}
      {change.isError && <ErrorState error={change.error} />}
    </div>
  );
}
