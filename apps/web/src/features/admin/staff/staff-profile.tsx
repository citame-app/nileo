import type { AdminStaff } from "@sob/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/** Public job title and description, agenda visibility and online booking. */
export function StaffProfilePanel({ member }: { member: AdminStaff }) {
  const { t } = useI18n();
  const online = useOnline();
  const queries = useQueryClient();
  const bioId = useId();
  const [jobTitle, setJobTitle] = useState(member.jobTitle ?? "");
  const [bio, setBio] = useState(member.bio ?? "");
  const [calendarVisible, setCalendarVisible] = useState(member.calendarVisible !== false);
  const [onlineBookable, setOnlineBookable] = useState(member.onlineBookable !== false);
  const save = useMutation({
    mutationFn: () =>
      api().admin.staff.update(member.id, {
        jobTitle: jobTitle.trim() || null,
        bio: bio.trim() || null,
        calendarVisible,
        onlineBookable,
      }),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ["admin"] });
      void queries.invalidateQueries({ queryKey: ["staff"] });
      void queries.invalidateQueries({ queryKey: ["availability"] });
    },
  });
  const changed = () => save.reset();
  return (
    <form
      aria-label={t("staff.profile.title")}
      className="grid gap-4 rounded-xl border border-line bg-surface p-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h3 className="font-semibold">{t("staff.profile.title")}</h3>
      <TextField
        label={t("staff.profile.jobTitle")}
        hint={t("staff.profile.jobTitleHint")}
        value={jobTitle}
        maxLength={80}
        onChange={(e) => {
          setJobTitle(e.target.value);
          changed();
        }}
      />
      <div className="grid gap-1.5">
        <label htmlFor={bioId} className="text-sm font-medium">
          {t("staff.profile.bio")}
        </label>
        <textarea
          id={bioId}
          aria-describedby={`${bioId}-hint`}
          className="min-h-24 rounded-lg border border-line bg-surface p-3"
          value={bio}
          maxLength={1000}
          onChange={(e) => {
            setBio(e.target.value);
            changed();
          }}
        />
        <span id={`${bioId}-hint`} className="text-sm text-muted">
          {t("staff.profile.bioHint")}
        </span>
      </div>
      <label className="flex min-h-11 items-start gap-3">
        <Checkbox
          className="mt-1"
          checked={calendarVisible}
          onChange={(e) => {
            setCalendarVisible(e.target.checked);
            changed();
          }}
        />
        <span>
          <span className="block font-medium">{t("staff.profile.calendarVisible")}</span>
          <span className="block text-sm text-muted">{t("staff.profile.calendarVisibleHint")}</span>
        </span>
      </label>
      <label className="flex min-h-11 items-start gap-3">
        <Checkbox
          className="mt-1"
          checked={onlineBookable}
          onChange={(e) => {
            setOnlineBookable(e.target.checked);
            changed();
          }}
        />
        <span>
          <span className="block font-medium">{t("staff.profile.onlineBookable")}</span>
          <span className="block text-sm text-muted">{t("staff.profile.onlineBookableHint")}</span>
        </span>
      </label>
      {save.isError && (
        <p role="alert" className="text-danger-fg">
          {t("staff.profile.error")}
        </p>
      )}
      {save.isSuccess && <p role="status">{t("staff.profile.saved")}</p>}
      <Button type="submit" disabled={!online || save.isPending}>
        {t("staff.profile.save")}
      </Button>
    </form>
  );
}
