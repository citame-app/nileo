/**
 * One person of the team: their name, their hours, time off and date shifts, how many clients
 * they look after at once, what their account may do (the owner decides) and whether they still
 * take bookings. Deactivating keeps their history; it is refused while they have bookings ahead.
 */
import { ApiError } from "@sob/api-client";
import {
  type AdminStaff,
  type ReviewedStaffAccess,
  type StaffAccessPreset,
  staffAccessPresetSchema,
} from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { isOwner, permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  ActionButton,
  Avatar,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Pill,
  Row,
  SectionTitle,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  Chip,
  catalogChanged,
  catalogRevision,
  confirm,
  FormFailure,
  isConflict,
  Notice,
  Page,
  Stepper,
  saveFailure,
  TextField,
} from "./shared";
import { accountFailure, presetLabel } from "./Team";

export function Member(props: { id: string }) {
  const nav = useNav();
  const canEdit = () => permissions()?.editSchedules === true;
  const staff = resource(
    () => (canEdit() ? catalogRevision() + 1 : null),
    async () => (await requireApi().admin.staff.list()).staff,
  );
  const member = computed(() => staff()?.find((m) => m.id === props.id));
  const missing = () => staff() !== undefined && !member();

  return (
    <Page testID="catalog-member" title={member()?.displayName ?? t("catalog.team.member")}>
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(staff.error() && !staff())}
          else={<ErrorState error={staff.error()} onRetry={staff.refetch} />}
        >
          <If when={!missing()} else={<EmptyState title={t("errors.notFound")} />}>
            <If when={member()} else={<Loading />}>
              {(m) => (
                <Scroll
                  class="flex-1"
                  contentClass="gap-1 p-4 pb-12"
                  keyboardShouldPersistTaps="handled"
                >
                  <Card class="flex-row items-center gap-3 p-4">
                    <Avatar name={m().displayName} size={56} />
                    <View class="flex-1 gap-1">
                      <Text class="text-lg font-semibold text-foreground">{m().displayName}</Text>
                      <View class="flex-row flex-wrap gap-1.5">
                        <Pill
                          tone={m().active ? "success" : "neutral"}
                          label={m().active ? t("catalog.team.active") : t("catalog.team.inactive")}
                        />
                        <Pill
                          label={
                            m().userId
                              ? m().accessPreset
                                ? presetLabel(m().accessPreset as StaffAccessPreset)
                                : t("catalog.team.hasAccount")
                              : t("catalog.team.noAccount")
                          }
                        />
                      </View>
                    </View>
                  </Card>

                  <SectionTitle>{t("catalog.member.schedule")}</SectionTitle>
                  <Card>
                    <Row
                      testID="member-hours"
                      title={t("catalog.hours.title")}
                      subtitle={t("catalog.member.hoursHint")}
                      onPress={() => nav.push({ kind: "catalog.hours", staffId: props.id })}
                    />
                    <Divider />
                    <Row
                      testID="member-time-off"
                      title={t("catalog.timeOff.title")}
                      subtitle={t("catalog.member.timeOffHint")}
                      onPress={() => nav.push({ kind: "catalog.timeOff", staffId: props.id })}
                    />
                    <Divider />
                    <Row
                      testID="member-date-shifts"
                      title={t("catalog.shifts.title")}
                      subtitle={t("catalog.member.shiftsHint")}
                      onPress={() => nav.push({ kind: "catalog.dateShifts", staffId: props.id })}
                    />
                  </Card>

                  <SectionTitle>{t("catalog.member.profile")}</SectionTitle>
                  <NameForm member={m()} />
                  <VisibilityForm member={m()} />

                  <SectionTitle>{t("catalog.capacity.title")}</SectionTitle>
                  <CapacityForm staffId={props.id} />

                  <If when={isOwner()}>
                    <SectionTitle>{t("catalog.access.title")}</SectionTitle>
                    <AccessForm member={m()} />
                  </If>

                  <SectionTitle>{t("catalog.member.status")}</SectionTitle>
                  <ActiveForm member={m()} />
                </Scroll>
              )}
            </If>
          </If>
        </If>
      </If>
    </Page>
  );
}

interface ProfileDraft {
  name: string;
  jobTitle: string;
  bio: string;
}

const profileOf = (member: AdminStaff): ProfileDraft => ({
  name: member.displayName,
  jobTitle: member.jobTitle ?? "",
  bio: member.bio ?? "",
});

/** Name, job title and the bio clients read when they book online. */
function NameForm(props: { member: AdminStaff }) {
  const edits = signal<Partial<ProfileDraft>>({});
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const saved = signal(false);
  const value = (): ProfileDraft => ({ ...profileOf(props.member), ...edits() });
  const changes = () => {
    const before = profileOf(props.member);
    const now = value();
    return {
      ...(now.name.trim() !== before.name ? { displayName: now.name.trim() } : {}),
      ...(now.jobTitle.trim() !== before.jobTitle ? { jobTitle: now.jobTitle.trim() || null } : {}),
      ...(now.bio.trim() !== before.bio ? { bio: now.bio.trim() || null } : {}),
    };
  };
  const dirty = () => Object.keys(changes()).length > 0;
  const edit = (field: keyof ProfileDraft) => (text: string) => {
    saved.set(false);
    edits.set({ ...edits(), [field]: text });
  };

  async function save() {
    if (busy() || !dirty()) return;
    if (!value().name.trim()) {
      failure.set(t("catalog.team.nameRequired"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    saved.set(false);
    try {
      await requireApi().admin.staff.update(props.member.id, changes());
      Haptics.notification("success");
      edits.set({});
      saved.set(true);
      catalogChanged();
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Card class="gap-3 p-4">
      <TextField
        testID="member-name"
        label={t("catalog.team.displayName")}
        hint={t("catalog.team.displayNameHint")}
        value={value().name}
        onChange={edit("name")}
        autoCapitalize="words"
        maxLength={200}
      />
      <TextField
        testID="member-job-title"
        label={t("catalog.member.jobTitle")}
        hint={t("catalog.member.jobTitleHint")}
        value={value().jobTitle}
        onChange={edit("jobTitle")}
        autoCapitalize="sentences"
        maxLength={80}
      />
      <TextField
        testID="member-bio"
        label={t("catalog.member.bio")}
        hint={t("catalog.member.bioHint")}
        value={value().bio}
        onChange={edit("bio")}
        multiline
        maxLength={1000}
      />
      <FormFailure text={failure()} />
      <If when={saved()}>
        <Notice text={t("catalog.saved")} />
      </If>
      <If when={dirty()}>
        <ActionButton
          testID="member-name-save"
          label={t("catalog.save")}
          busy={busy()}
          onPress={() => void save()}
        />
      </If>
    </Card>
  );
}

/** Whether the person shows in the agenda by default and can be booked online. */
function VisibilityForm(props: { member: AdminStaff }) {
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function set(change: { calendarVisible?: boolean; onlineBookable?: boolean }) {
    if (busy()) return;
    busy.set(true);
    failure.set(null);
    try {
      await requireApi().admin.staff.update(props.member.id, change);
      Haptics.notification("success");
      catalogChanged();
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Card>
      <Toggle
        testID="member-calendar-visible"
        label={t("catalog.member.calendarVisible")}
        hint={t("catalog.member.calendarVisibleHint")}
        checked={props.member.calendarVisible !== false}
        disabled={busy()}
        onChange={(calendarVisible) => void set({ calendarVisible })}
      />
      <Divider />
      <Toggle
        testID="member-online-bookable"
        label={t("catalog.member.onlineBookable")}
        hint={t("catalog.member.onlineBookableHint")}
        checked={props.member.onlineBookable !== false}
        disabled={busy()}
        onChange={(onlineBookable) => void set({ onlineBookable })}
      />
      <FormFailure text={failure()} />
    </Card>
  );
}

function CapacityForm(props: { staffId: string }) {
  const capacity = resource(
    () => props.staffId,
    (id) => requireApi().schedulingPolicy.capacity(id),
  );
  const chosen = signal<number | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const notice = signal<"saved" | "conflict" | null>(null);
  const value = () => chosen() ?? capacity()?.maxConcurrent ?? 1;

  async function save() {
    const current = capacity();
    if (!current || busy() || value() === current.maxConcurrent) return;
    const ok = await confirm({
      title: t("catalog.capacity.confirmTitle", { count: value() }),
      description: t("catalog.capacity.confirmMessage"),
      action: t("catalog.save"),
    });
    if (!ok) return;
    busy.set(true);
    failure.set(null);
    notice.set(null);
    try {
      await requireApi().schedulingPolicy.setCapacity(props.staffId, {
        version: current.version,
        maxConcurrent: value(),
        confirmed: true,
      });
      Haptics.notification("success");
      chosen.set(null);
      notice.set("saved");
      capacity.refetch();
    } catch (error) {
      Haptics.notification("error");
      if (error instanceof ApiError && error.code === "slot_taken")
        // A lower limit that doesn't fit: nothing changed and the choice stays to review.
        failure.set(t("catalog.capacity.occupied"));
      else if (isConflict(error)) {
        chosen.set(null);
        notice.set("conflict");
        capacity.refetch();
      } else failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Card class="gap-3 p-4">
      <If
        when={!(capacity.error() && !capacity())}
        else={
          <View class="gap-2">
            <Text class="text-sm text-danger-fg">{failureText(capacity.error())}</Text>
            <ActionButton
              tone="secondary"
              label={t("common.retry")}
              onPress={() => capacity.refetch()}
            />
          </View>
        }
      >
        <If when={capacity()} else={<Loading />}>
          <Text class="text-sm text-muted-foreground">{t("catalog.capacity.hint")}</Text>
          <Stepper
            testID="member-capacity"
            label={t("catalog.capacity.title")}
            value={value()}
            min={1}
            max={6}
            onChange={(count) => {
              notice.set(null);
              chosen.set(count);
            }}
          />
          <If when={notice()}>
            <Notice
              tone={notice() === "conflict" ? "warning" : "success"}
              text={notice() === "conflict" ? t("errors.conflict") : t("catalog.saved")}
            />
          </If>
          <FormFailure text={failure()} />
          <If when={value() !== capacity()?.maxConcurrent}>
            <ActionButton
              testID="member-capacity-save"
              label={t("catalog.save")}
              busy={busy()}
              onPress={() => void save()}
            />
          </If>
        </If>
      </If>
    </Card>
  );
}

/** Owner only: the access preset of the person's account, or an account for their calendar. */
function AccessForm(props: { member: AdminStaff }) {
  const access = resource(
    () => props.member.id,
    (id) => requireApi().admin.staff.access(id),
  );
  const chosen = signal<StaffAccessPreset | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const preset = () => chosen() ?? access()?.access.preset ?? "professional";
  const canChange = () => {
    const role = access()?.access.accountRole;
    return role === null || role === "staff";
  };

  async function save(review: ReviewedStaffAccess) {
    if (busy() || preset() === review.access.preset) return;
    busy.set(true);
    failure.set(null);
    notice.set(null);
    try {
      await requireApi().admin.staff.setAccess(review.access.staffId, {
        generation: review.generation,
        accountId: review.accountId,
        version: review.access.version,
        preset: preset(),
      });
      Haptics.notification("success");
      chosen.set(null);
      notice.set(t("catalog.saved"));
      access.refetch();
      catalogChanged();
    } catch (error) {
      Haptics.notification("error");
      if (isConflict(error)) {
        chosen.set(null);
        notice.set(t("errors.conflict"));
        access.refetch();
      } else failure.set(saveFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <Card class="gap-3 p-4">
      <If
        when={!(access.error() && !access())}
        else={
          <View class="gap-2">
            <Text class="text-sm text-danger-fg">{failureText(access.error())}</Text>
            <ActionButton
              tone="secondary"
              label={t("common.retry")}
              onPress={() => access.refetch()}
            />
          </View>
        }
      >
        <If when={access()} else={<Loading />}>
          {(review) => (
            <View class="gap-3">
              <If when={review().accountEmail}>
                <Text class="text-sm text-foreground">
                  {t("catalog.access.linked", { email: review().accountEmail ?? "" })}
                </Text>
              </If>
              <If
                when={canChange()}
                else={
                  <Text class="text-sm text-muted-foreground">{t("catalog.access.owner")}</Text>
                }
              >
                <Text class="text-sm text-muted-foreground">{t("catalog.access.hint")}</Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={staffAccessPresetSchema.options}>
                    {(option) => (
                      <Chip
                        testID={`member-preset-${option()}`}
                        label={presetLabel(option())}
                        selected={preset() === option()}
                        disabled={busy()}
                        onPress={() => {
                          notice.set(null);
                          chosen.set(option());
                        }}
                      />
                    )}
                  </Each>
                </View>
                <Text class="text-xs text-muted-foreground">{presetHint(preset())}</Text>
                <If when={notice()}>
                  <Notice tone="success" text={notice() ?? ""} />
                </If>
                <FormFailure text={failure()} />
                <If when={preset() !== review().access.preset}>
                  <ActionButton
                    testID="member-preset-save"
                    label={t("catalog.access.save")}
                    busy={busy()}
                    onPress={() => void save(review())}
                  />
                </If>
              </If>
              <If when={review().accountId === null}>
                <LinkAccount member={props.member} review={review()} onLinked={access.refetch} />
              </If>
            </View>
          )}
        </If>
      </If>
    </Card>
  );
}

function presetHint(preset: StaffAccessPreset): string {
  switch (preset) {
    case "manager":
      return t("catalog.access.managerHint");
    case "receptionist":
      return t("catalog.access.receptionistHint");
    case "restricted":
      return t("catalog.access.restrictedHint");
    default:
      return t("catalog.access.professionalHint");
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A login for a calendar that has none: an invitation by email, or a password given now. */
function LinkAccount(props: {
  member: AdminStaff;
  review: ReviewedStaffAccess;
  onLinked: () => void;
}) {
  const email = signal("");
  const invite = signal(true);
  const password = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const done = signal<string | null>(null);

  async function save() {
    if (busy()) return;
    const problem = !EMAIL.test(email().trim())
      ? t("catalog.team.emailInvalid")
      : !invite() && password().length < 8
        ? t("catalog.team.passwordShort")
        : null;
    if (problem) {
      failure.set(problem);
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      const result = await requireApi().admin.staff.create({
        name: props.member.displayName,
        email: email().trim(),
        ...(invite() ? {} : { password: password() }),
        existingCalendar: {
          staffId: props.review.access.staffId,
          version: props.review.access.version,
          generation: props.review.generation,
        },
      });
      Haptics.notification("success");
      done.set(
        result.invited
          ? t("catalog.team.invited", { email: result.email })
          : t("catalog.team.createdDone"),
      );
      catalogChanged();
      props.onLinked();
    } catch (error) {
      Haptics.notification("error");
      failure.set(isConflict(error) ? t("errors.conflict") : accountFailure(error));
      if (isConflict(error)) props.onLinked();
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-3 border-t border-border pt-3">
      <Text class="text-base font-semibold text-foreground">{t("catalog.access.linkTitle")}</Text>
      <Text class="text-sm text-muted-foreground">{t("catalog.access.linkHint")}</Text>
      <TextField
        testID="member-link-email"
        label={t("catalog.team.email")}
        value={email()}
        onChange={(value) => email.set(value)}
        keyboardType="email-address"
        autoCapitalize="none"
        maxLength={320}
      />
      <View class="rounded-(--radius-lg) border border-border">
        <Toggle
          testID="member-link-invite"
          label={t("catalog.team.invite")}
          hint={t("catalog.team.inviteHint")}
          checked={invite()}
          onChange={(value) => {
            invite.set(value);
            password.set("");
          }}
        />
      </View>
      <If when={!invite()}>
        <TextField
          testID="member-link-password"
          label={t("catalog.team.password")}
          hint={t("catalog.team.passwordHint")}
          value={password()}
          onChange={(value) => password.set(value)}
          autoCapitalize="none"
          masked
          maxLength={128}
        />
      </If>
      <If when={done()}>
        <Notice text={done() ?? ""} />
      </If>
      <FormFailure text={failure()} />
      <ActionButton
        testID="member-link-save"
        tone="secondary"
        label={invite() ? t("catalog.team.sendInvite") : t("catalog.team.create")}
        busy={busy()}
        onPress={() => void save()}
      />
    </View>
  );
}

function ActiveForm(props: { member: AdminStaff }) {
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function setActive(active: boolean) {
    if (busy()) return;
    if (
      !active &&
      !(await confirm({
        title: t("catalog.member.deactivateTitle", { name: props.member.displayName }),
        description: t("catalog.member.deactivateMessage"),
        action: t("catalog.member.deactivate"),
        destructive: true,
      }))
    )
      return;
    busy.set(true);
    failure.set(null);
    try {
      await requireApi().admin.staff.update(props.member.id, { active });
      Haptics.notification("success");
      catalogChanged();
    } catch (error) {
      Haptics.notification("error");
      failure.set(
        error instanceof ApiError && error.code === "has_future_appointments"
          ? t("catalog.member.hasAppointments")
          : saveFailure(error),
      );
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-3">
      <FormFailure text={failure()} />
      <ActionButton
        testID={props.member.active ? "member-deactivate" : "member-activate"}
        tone={props.member.active ? "danger" : "secondary"}
        label={props.member.active ? t("catalog.member.deactivate") : t("catalog.member.activate")}
        busy={busy()}
        onPress={() => void setActive(!props.member.active)}
      />
    </View>
  );
}
