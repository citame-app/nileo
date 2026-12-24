/**
 * The team: everyone with a calendar, the active ones first. The owner adds a person here: they
 * get an account by email invitation (or a password the owner gives them) and a calendar.
 */
import { ApiError } from "@sob/api-client";
import type { AdminStaff, StaffAccessPreset } from "@sob/contracts";
import { computed, List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  ActionButton,
  Avatar,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  HeaderActions,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  AddButton,
  catalogChanged,
  catalogRevision,
  FormFailure,
  FormSheet,
  Notice,
  Page,
  saveFailure,
  TextField,
} from "./shared";

/** "Encargada", "Recepción"…: what an access preset lets someone do, by its name. */
export function presetLabel(preset: StaffAccessPreset): string {
  switch (preset) {
    case "manager":
      return t("roles.manager");
    case "receptionist":
      return t("roles.receptionist");
    case "restricted":
      return t("roles.restricted");
    default:
      return t("roles.professional");
  }
}

export function Team() {
  const nav = useNav();
  const canEdit = () => permissions()?.editSchedules === true;
  const canCreate = () => permissions()?.manageAccounts === true;
  const staff = resource(
    () => (canEdit() ? catalogRevision() + 1 : null),
    async () => (await requireApi().admin.staff.list()).staff,
  );
  const sorted = computed(() =>
    [...(staff() ?? [])].sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        a.displayName.localeCompare(b.displayName, displayLocale()),
    ),
  );
  const creating = signal(false);
  const created = signal<string | null>(null);

  return (
    <Page
      testID="catalog-team"
      title={t("catalog.team.title")}
      right={
        <HeaderActions when={canCreate()}>
          <AddButton
            testID="member-add"
            label={t("catalog.team.add")}
            onPress={() => {
              created.set(null);
              creating.set(true);
            }}
          />
        </HeaderActions>
      }
    >
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(staff.error() && !staff())}
          else={<ErrorState error={staff.error()} onRetry={staff.refetch} />}
        >
          <If when={created()}>
            <View class="px-4 pt-3">
              <Notice testID="member-created" text={created() ?? ""} />
            </View>
          </If>
          <If when={staff()} else={<Loading />}>
            <List
              testID="team-list"
              each={sorted()}
              keyExtractor={(member) => member.id}
              estimatedItemSize={72}
              refreshing={staff.loading() && staff() !== undefined}
              onRefresh={staff.refetch}
              style={{ flex: 1 }}
              contentClass="px-4 pb-8 pt-2"
              empty={() => (
                <EmptyState
                  title={t("catalog.team.emptyTitle")}
                  message={t("catalog.team.emptyMessage")}
                />
              )}
            >
              {(member) => (
                <MemberRow
                  member={member()}
                  onPress={() => nav.push({ kind: "catalog.member", id: member().id })}
                />
              )}
            </List>
          </If>
        </If>
      </If>
      <FormSheet
        open={creating()}
        title={t("catalog.team.newTitle")}
        onClose={() => creating.set(false)}
      >
        <If when={creating()}>
          <NewMemberForm
            onClose={() => creating.set(false)}
            onCreated={(text) => {
              creating.set(false);
              created.set(text);
              catalogChanged();
            }}
          />
        </If>
      </FormSheet>
    </Page>
  );
}

function MemberRow(props: { member: AdminStaff; onPress: () => void }) {
  const details = () =>
    [
      t("catalog.team.servicesCount", { count: props.member.serviceIds.length }),
      props.member.userId
        ? props.member.accessPreset
          ? presetLabel(props.member.accessPreset)
          : t("catalog.team.hasAccount")
        : t("catalog.team.noAccount"),
    ].join(" · ");
  return (
    <Button
      testID={`member-${props.member.id}`}
      onPress={props.onPress}
      class="min-h-16 flex-row items-center gap-3 border-b border-border py-3 active:bg-muted"
    >
      <Avatar name={props.member.displayName} />
      <View class="flex-1 gap-1">
        <Text class="text-base font-medium text-foreground">{props.member.displayName}</Text>
        <Text class="text-sm text-muted-foreground">{details()}</Text>
      </View>
      <If when={!props.member.active}>
        <Pill label={t("catalog.team.inactive")} />
      </If>
      <Text class="text-2xl text-muted-foreground">›</Text>
    </Button>
  );
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Why creating an account failed, as the form says it. */
export function accountFailure(error: unknown): string {
  if (error instanceof ApiError && error.code === "invalid_state")
    return t("catalog.team.emailTaken");
  if (error instanceof ApiError && error.code === "email_unavailable")
    return t("catalog.team.emailUnavailable");
  return saveFailure(error);
}

function NewMemberForm(props: { onClose: () => void; onCreated: (text: string) => void }) {
  const name = signal("");
  const displayName = signal("");
  const email = signal("");
  // Inviting is the default: nobody has to pick, know or pass on someone's password.
  const invite = signal(true);
  const password = signal("");
  const busy = signal(false);
  const failure = signal<string | null>(null);

  async function save() {
    if (busy()) return;
    const problem = !name().trim()
      ? t("catalog.team.nameRequired")
      : !EMAIL.test(email().trim())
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
        email: email().trim(),
        name: name().trim(),
        ...(invite() ? {} : { password: password() }),
        ...(displayName().trim() ? { displayName: displayName().trim() } : {}),
      });
      Haptics.notification("success");
      props.onCreated(
        result.invited
          ? t("catalog.team.invited", { email: result.email })
          : t("catalog.team.createdDone"),
      );
    } catch (error) {
      Haptics.notification("error");
      failure.set(accountFailure(error));
    } finally {
      busy.set(false);
    }
  }

  return (
    <View class="gap-4">
      <TextField
        testID="member-new-name"
        label={t("catalog.team.name")}
        value={name()}
        onChange={(value) => name.set(value)}
        autoCapitalize="words"
        maxLength={200}
      />
      <TextField
        testID="member-new-display"
        label={t("catalog.team.displayName")}
        hint={t("catalog.team.displayNameHint")}
        value={displayName()}
        onChange={(value) => displayName.set(value)}
        placeholder={t("catalog.optional")}
        autoCapitalize="words"
        maxLength={200}
      />
      <TextField
        testID="member-new-email"
        label={t("catalog.team.email")}
        value={email()}
        onChange={(value) => email.set(value)}
        keyboardType="email-address"
        autoCapitalize="none"
        maxLength={320}
      />
      <View class="rounded-(--radius-lg) border border-border">
        <Toggle
          testID="member-new-invite"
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
          testID="member-new-password"
          label={t("catalog.team.password")}
          hint={t("catalog.team.passwordHint")}
          value={password()}
          onChange={(value) => password.set(value)}
          autoCapitalize="none"
          masked
          maxLength={128}
        />
      </If>
      <FormFailure text={failure()} />
      <ActionButton
        testID="member-new-save"
        label={invite() ? t("catalog.team.sendInvite") : t("catalog.team.create")}
        busy={busy()}
        onPress={() => void save()}
      />
      <ActionButton
        tone="ghost"
        label={t("common.cancel")}
        disabled={busy()}
        onPress={props.onClose}
      />
    </View>
  );
}
