/**
 * Online bookings waiting for the salon ("Reservas por confirmar"): accept or reject each one,
 * optionally with a message for the client. The time stays reserved while it waits.
 */
import { CLIENT_MESSAGE_MAX, type PendingApproval } from "@sob/contracts";
import { List, resource, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../data/api";
import { displayLocale } from "../data/preferences";
import { timeZone } from "../data/workspace";
import { formatDateTime, sentenceCase } from "../format";
import { ActionButton, EmptyState, ErrorState, failureText, Loading, Pill } from "../ui/kit";
import { Field } from "./settings/parts";

/** How many bookings wait for confirmation, for the inbox badge. */
export const pendingApprovals = signal<number | null>(null);

export async function refreshPendingApprovals() {
  try {
    const page = await requireApi().appointments.pendingApprovals();
    pendingApprovals.set(page.total);
  } catch {
    // The badge is a hint; the list itself shows the error.
  }
}

export function PendingApprovalsList(props: { onOpen: (appointmentId: string) => void }) {
  const list = resource(async () => {
    const page = await requireApi().appointments.pendingApprovals();
    pendingApprovals.set(page.total);
    return page;
  });
  return (
    <If
      when={!(list.error() && !list())}
      else={<ErrorState error={list.error()} onRetry={list.refetch} />}
    >
      <If when={list()} else={<Loading />}>
        <List
          testID="pending-approvals"
          each={list()?.entries ?? []}
          keyExtractor={(entry) => entry.id}
          estimatedItemSize={220}
          refreshing={list.loading() && list() !== undefined}
          onRefresh={list.refetch}
          style={{ flex: 1 }}
          contentClass="p-4 gap-3"
          empty={() => <EmptyState title={t("approvals.empty")} message={t("approvals.lead")} />}
        >
          {(entry) => (
            <PendingCard entry={entry()} onOpen={props.onOpen} onDecided={list.refetch} />
          )}
        </List>
      </If>
    </If>
  );
}

function PendingCard(props: {
  entry: PendingApproval;
  onOpen: (appointmentId: string) => void;
  onDecided: () => void;
}) {
  const message = signal("");
  const busy = signal<"accept" | "reject" | null>(null);
  const failure = signal<string | null>(null);
  async function decide(decision: "accept" | "reject") {
    if (busy()) return;
    busy.set(decision);
    failure.set(null);
    try {
      const text = message().trim();
      await requireApi().appointments.decideApproval(props.entry.id, {
        version: props.entry.version,
        decision,
        ...(text ? { message: text } : {}),
      });
      Haptics.notification("success");
      props.onDecided();
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
    } finally {
      busy.set(null);
    }
  }
  return (
    <View class="gap-3 rounded-(--radius-xl) border border-border bg-card p-4">
      <View class="flex-row items-center justify-between">
        <Pill label={t("approvals.pending")} tone="warning" />
        <Text class="text-xs text-muted-foreground">{props.entry.staffName}</Text>
      </View>
      <Button onPress={() => props.onOpen(props.entry.id)} class="active:bg-muted">
        <Text class="text-base font-semibold text-foreground">{props.entry.clientName}</Text>
      </Button>
      <Text class="text-sm text-muted-foreground line-clamp-2">
        {props.entry.serviceNames.join(" · ")}
      </Text>
      <Text class="text-sm text-foreground">
        {sentenceCase(formatDateTime(props.entry.startsAt, displayLocale(), timeZone()))}
      </Text>
      <If when={props.entry.customerComment}>
        <Text class="text-sm text-muted-foreground">
          {t("approvals.comment", { comment: props.entry.customerComment ?? "" })}
        </Text>
      </If>
      <If when={props.entry.expiresAt}>
        <Text class="text-sm text-warning-fg">
          {t("approvals.expires", {
            when: formatDateTime(props.entry.expiresAt ?? "", displayLocale(), timeZone()),
          })}
        </Text>
      </If>
      <Field
        testID={`approval-message-${props.entry.id}`}
        label={t("approvals.message")}
        hint={t("approvals.messageHint")}
        value={message()}
        onChange={(value) => message.set(value)}
        multiline
        maxLength={CLIENT_MESSAGE_MAX}
      />
      <If when={failure()}>
        <Text class="text-sm text-danger-fg">{failure()}</Text>
      </If>
      <View class="flex-row gap-3">
        <ActionButton
          testID={`approval-accept-${props.entry.id}`}
          class="flex-1"
          label={t("approvals.accept")}
          busy={busy() === "accept"}
          disabled={busy() !== null}
          onPress={() => void decide("accept")}
        />
        <ActionButton
          testID={`approval-reject-${props.entry.id}`}
          class="flex-1"
          tone="secondary"
          label={t("approvals.reject")}
          busy={busy() === "reject"}
          disabled={busy() !== null}
          onPress={() => void decide("reject")}
        />
      </View>
    </View>
  );
}
