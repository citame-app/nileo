import { type FamilyScope, familyQueryKey } from "@sob/api-client";
import {
  FAMILY_MEMBERS_MAX,
  type FamilyMember,
  type FamilyRelationship,
  familyRelationshipSchema,
} from "@sob/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { cn } from "~/lib/cn";

export function useFamily(scope: FamilyScope | null) {
  return useQuery({
    queryKey: scope ? familyQueryKey(scope) : ["family", "none"],
    queryFn: ({ signal }) => (scope ? api().family.list(scope, signal) : { members: [] }),
    enabled: scope !== null,
  });
}

function useRelationships() {
  const { t } = useI18n();
  return familyRelationshipSchema.options.map((value) => ({
    value,
    label: t(`family.relationship.${value}`),
  }));
}

/** Name and relationship of one person; used to add someone or to edit them. */
function PersonForm({
  scope,
  member,
  onDone,
}: {
  scope: FamilyScope;
  member?: FamilyMember;
  onDone: (members: FamilyMember[]) => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const client = useQueryClient();
  const relationships = useRelationships();
  const [name, setName] = useState(member?.name ?? "");
  const [relationship, setRelationship] = useState<FamilyRelationship>(
    member?.relationship ?? "child",
  );
  const save = useMutation({
    mutationFn: () => {
      const input = { name: name.trim(), relationship };
      return member ? api().family.update(scope, member.id, input) : api().family.add(scope, input);
    },
    onSuccess: (data) => {
      client.setQueryData(familyQueryKey(scope), data);
      onDone(data.members);
    },
  });
  return (
    // Not a <form>: the booking step and the salon's booking form already are one.
    <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
      <div className="grid gap-3 sm:grid-cols-2">
        <TextField
          label={t("family.name")}
          value={name}
          maxLength={120}
          autoComplete="off"
          onChange={(event) => setName(event.target.value)}
        />
        <SelectField
          label={t("family.relationship")}
          value={relationship}
          options={relationships}
          onChange={(value) => setRelationship(value as FamilyRelationship)}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          disabled={!online || !name.trim() || save.isPending}
          onClick={() => save.mutate()}
        >
          {member ? t("family.save") : t("family.add")}
        </Button>
        <Button type="button" variant="ghost" onClick={() => onDone([])}>
          {t("family.cancel")}
        </Button>
      </div>
      {save.isError && (
        <div className="sm:col-span-2">
          <ErrorState error={save.error} />
        </div>
      )}
    </div>
  );
}

/** The list of people a client books for, with add, edit and remove. */
export function FamilyManager({
  scope,
  editable = true,
}: {
  scope: FamilyScope;
  editable?: boolean;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const client = useQueryClient();
  const family = useFamily(scope);
  const relationships = useRelationships();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const archive = useMutation({
    mutationFn: (member: FamilyMember) => api().family.archive(scope, member.id),
    onSuccess: (data, member) => {
      client.setQueryData(familyQueryKey(scope), data);
      toast.success(t("family.removed", { name: member.name }));
    },
  });
  const own = scope === "own";
  return (
    <section aria-labelledby="family-title" className="space-y-3">
      <h3 id="family-title" className="text-heading">
        {t(own ? "family.title" : "family.staffTitle")}
      </h3>
      <p className="text-sm text-muted">{t(own ? "family.lead" : "family.staffLead")}</p>
      {family.isPending ? (
        <Skeleton className="h-16" />
      ) : family.isError ? (
        <ErrorState error={family.error} onRetry={() => void family.refetch()} />
      ) : (
        <>
          {family.data.members.length === 0 && editing !== "new" && (
            <p className="text-muted">{t("family.empty")}</p>
          )}
          <ul className="divide-y divide-line rounded-xl border border-line empty:hidden">
            {family.data.members.map((member) => (
              <li key={member.id} className="space-y-3 p-3">
                {editing === member.id ? (
                  <PersonForm scope={scope} member={member} onDone={() => setEditing(null)} />
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="break-words font-medium">{member.name}</p>
                      <p className="text-sm text-muted">
                        {relationships.find((r) => r.value === member.relationship)?.label}
                      </p>
                    </div>
                    {editable && (
                      <div className="flex gap-2">
                        <Button variant="ghost" onClick={() => setEditing(member.id)}>
                          {t("family.edit")}
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={!online || archive.isPending}
                          title={t("family.removeHelp")}
                          onClick={() => archive.mutate(member)}
                        >
                          {t("family.remove")}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
          {archive.isError && <ErrorState error={archive.error} />}
          {editable &&
            (editing === "new" ? (
              <PersonForm scope={scope} onDone={() => setEditing(null)} />
            ) : family.data.members.length < FAMILY_MEMBERS_MAX ? (
              <Button variant="secondary" onClick={() => setEditing("new")}>
                {t("family.add")}
              </Button>
            ) : (
              <p className="text-sm text-muted">
                {t("family.limit", { count: FAMILY_MEMBERS_MAX })}
              </p>
            ))}
        </>
      )}
    </section>
  );
}

/**
 * "Who is the appointment for?" during booking. `""` means the booking client; otherwise the
 * id of a saved person. New people can be added without leaving the step.
 */
export function AttendeePicker({
  scope,
  value,
  onChange,
  disabled,
  selfLabel,
}: {
  scope: FamilyScope;
  /** Label of the booking client's own option; "For me" by default. */
  selfLabel?: string;
  value: string;
  onChange: (attendeeId: string) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const family = useFamily(scope);
  const [adding, setAdding] = useState(false);
  const [other, setOther] = useState(value !== "");
  const members = family.data?.members ?? [];
  const own = scope === "own";
  const forOther = other || value !== "";
  const choose = (next: boolean) => {
    setOther(next);
    if (!next) {
      setAdding(false);
      onChange("");
    } else if (members[0]) onChange(members[0].id);
    else if (family.isSuccess) setAdding(true);
  };
  // "Someone else" chosen before the saved people loaded: pick the first one once they arrive.
  const first = members[0]?.id;
  useEffect(() => {
    if (other && value === "" && first && !adding) onChange(first);
  }, [other, value, first, adding, onChange]);
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="mb-1.5 text-sm font-medium">{t("family.who")}</legend>
      <div className="flex gap-1 rounded-lg bg-sunken p-1">
        {[false, true].map((option) => (
          <button
            key={String(option)}
            type="button"
            aria-pressed={forOther === option}
            onClick={() => choose(option)}
            className={cn(
              "min-h-11 flex-1 rounded-md px-3 text-sm font-medium transition-colors",
              forOther === option ? "bg-surface text-fg shadow-sm" : "text-muted hover:text-fg",
            )}
          >
            {option ? t("family.someoneElse") : (selfLabel ?? t("family.me"))}
          </button>
        ))}
      </div>
      {forOther && members.length > 0 && (
        <SelectField
          label={t("family.who")}
          hideLabel
          value={value || (members[0]?.id ?? "")}
          options={members.map((member) => ({ value: member.id, label: member.name }))}
          onChange={onChange}
        />
      )}
      {own && <p className="text-sm text-muted">{t("family.whoHint")}</p>}
      {!forOther ? null : adding ? (
        <PersonForm
          scope={scope}
          onDone={(next) => {
            setAdding(false);
            const added = next.find((member) => !members.some((m) => m.id === member.id));
            if (added) onChange(added.id);
          }}
        />
      ) : (
        members.length < FAMILY_MEMBERS_MAX &&
        family.isSuccess && (
          <Button type="button" variant="ghost" onClick={() => setAdding(true)}>
            {t("bookingUx.family.add")}
          </Button>
        )
      )}
      {family.isError && <ErrorState error={family.error} onRetry={() => void family.refetch()} />}
    </fieldset>
  );
}

/** "For Marta" on appointments booked for someone else. */
export function AttendeeLine({
  attendee,
  clientName,
  className = "text-sm text-muted",
}: {
  attendee: { name: string } | null | undefined;
  clientName?: string;
  className?: string;
}) {
  const { t } = useI18n();
  if (!attendee) return null;
  return (
    <p className={className}>
      {clientName
        ? t("family.forBookedBy", { name: attendee.name, client: clientName })
        : t("family.for", { name: attendee.name })}
    </p>
  );
}
