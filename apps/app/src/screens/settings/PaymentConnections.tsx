/**
 * What the counter talks to (owner): the card terminal or cash machine of a payment method, and
 * the addresses told about every payment and refund. Each one has a signing secret that the API
 * gives once, so it stays on screen until it is copied.
 */
import type {
  CounterPaymentMethod,
  HookTestResult,
  PaymentHook,
  PaymentHookEvent,
} from "@sob/contracts";
import { Clipboard, resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import { ActionButton, Card, Divider, failureText, SectionTitle } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { Banner, confirm, Field, Loaded, type Message } from "./parts";

const EVENTS = ["payment.succeeded", "payment.refunded"] as const;
const EVENT_LABEL: Record<PaymentHookEvent, () => string> = {
  "payment.succeeded": () => t("settings.hooks.payments"),
  "payment.refunded": () => t("settings.hooks.refunds"),
};

/** The host of an address, short enough for one line. */
export function hostOf(url: string): string {
  return /^https?:\/\/([^/?#]+)/i.exec(url.trim())?.[1] ?? url;
}

function testMessage(result: HookTestResult): Message {
  if (result.ok)
    return {
      text: t("settings.hooks.testOk", { status: result.status ?? 200 }),
      tone: "success",
    };
  const text =
    result.error === "http"
      ? t("settings.hooks.testHttp", { status: result.status ?? 0 })
      : result.error === "timeout"
        ? t("settings.hooks.testTimeout")
        : result.error === "not_public"
          ? t("settings.hooks.testNotPublic")
          : t("settings.hooks.testUnreachable");
  return { text, tone: "danger" };
}

/** One request at a time, with what became of it. */
function requests() {
  const busy = signal<string | null>(null);
  const message = signal<Message | null>(null);
  async function run(name: string, request: () => Promise<Message | null>) {
    if (busy()) return;
    busy.set(name);
    message.set(null);
    try {
      message.set(await request());
      Haptics.notification(message()?.tone === "danger" ? "error" : "success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      busy.set(null);
    }
  }
  return { busy, message, run };
}

/** The secret is readable once; it stays until whoever copies it says so. */
function Secret(props: { value: string; onSaved: () => void }) {
  const copied = signal(false);
  return (
    <View testID="hook-secret" class="gap-3 rounded-(--radius-lg) bg-muted p-4">
      <Text class="text-base font-semibold text-foreground">{t("settings.hooks.secret")}</Text>
      <Text class="text-sm text-muted-foreground">{t("settings.hooks.secretHelp")}</Text>
      <Text testID="hook-secret-value" class="select-text text-sm text-foreground">
        {props.value}
      </Text>
      <ActionButton
        testID="hook-secret-copy"
        tone="secondary"
        label={t(copied() ? "settings.hooks.copied" : "settings.hooks.copy")}
        onPress={() =>
          void Clipboard.writeText(props.value).then((result) => copied.set(result !== "failed"))
        }
      />
      <ActionButton
        testID="hook-secret-saved"
        tone="ghost"
        label={t("settings.hooks.secretSaved")}
        onPress={props.onSaved}
      />
    </View>
  );
}

/** Connects a payment method with the device that charges it. */
export function TerminalConnection(props: { method: CounterPaymentMethod; onChanged: () => void }) {
  const id = () => props.method.id;
  const open = signal(false);
  const connection = resource(
    () => (open() ? id() : null),
    (method) => requireApi().commerce.terminal(method),
  );
  const typed = signal<string | null>(null);
  const secret = signal<string | null>(null);
  const { busy, message, run } = requests();
  const saved = () => connection()?.url ?? null;
  const url = () => (typed() ?? saved() ?? "").trim();

  const save = (rotateSecret = false) =>
    run(rotateSecret ? "rotate" : "save", async () => {
      const result = await requireApi().commerce.connectTerminal(id(), {
        url: rotateSecret ? (saved() ?? url()) : url(),
        ...(rotateSecret ? { rotateSecret } : {}),
      });
      connection.mutate({ url: result.url });
      typed.set(null);
      secret.set(result.secret ?? null);
      props.onChanged();
      return result.secret ? null : { text: t("settings.saved"), tone: "success" };
    });

  async function disconnect() {
    if (
      !(await confirm(
        t("settings.terminal.disconnectTitle"),
        t("settings.terminal.disconnectHelp"),
        t("settings.terminal.disconnect"),
      ))
    )
      return;
    await run("disconnect", async () => {
      await requireApi().commerce.disconnectTerminal(id());
      connection.mutate({ url: null });
      typed.set(null);
      secret.set(null);
      props.onChanged();
      return null;
    });
  }

  return (
    <View class="gap-3">
      <ActionButton
        testID={`terminal-${id()}-open`}
        tone="ghost"
        label={t(
          open()
            ? "settings.terminal.hide"
            : props.method.terminal
              ? "settings.terminal.connected"
              : "settings.terminal.open",
        )}
        onPress={() => open.set(!open())}
      />
      <If when={open()}>
        <Loaded value={connection()} error={connection.error()} onRetry={connection.refetch}>
          {() => (
            <View class="gap-3">
              <Text class="text-sm text-muted-foreground">{t("settings.terminal.help")}</Text>
              <Field
                testID={`terminal-${id()}-url`}
                label={t("settings.hooks.url")}
                hint={t("settings.hooks.urlHelp")}
                value={typed() ?? saved() ?? ""}
                onChange={(value) => {
                  typed.set(value);
                  message.set(null);
                }}
                placeholder="https://"
                keyboardType="url"
                autoCapitalize="none"
                maxLength={2000}
              />
              <If when={secret()}>
                {(value) => <Secret value={value()} onSaved={() => secret.set(null)} />}
              </If>
              <If when={message()}>{(m) => <Banner message={m()} />}</If>
              <If when={url() !== (saved() ?? "")}>
                <ActionButton
                  testID={`terminal-${id()}-save`}
                  label={t(saved() ? "settings.terminal.saveUrl" : "settings.terminal.save")}
                  busy={busy() === "save"}
                  disabled={busy() !== null || !url()}
                  onPress={() => void save()}
                />
              </If>
              <If when={saved()}>
                <ActionButton
                  testID={`terminal-${id()}-test`}
                  tone="secondary"
                  label={t("settings.hooks.test")}
                  busy={busy() === "test"}
                  disabled={busy() !== null}
                  onPress={() =>
                    void run("test", async () =>
                      testMessage(await requireApi().commerce.testTerminal(id())),
                    )
                  }
                />
                <ActionButton
                  testID={`terminal-${id()}-rotate`}
                  tone="ghost"
                  label={t("settings.hooks.rotate")}
                  busy={busy() === "rotate"}
                  disabled={busy() !== null}
                  onPress={() => void save(true)}
                />
                <ActionButton
                  testID={`terminal-${id()}-disconnect`}
                  tone="ghost"
                  label={t("settings.terminal.disconnect")}
                  busy={busy() === "disconnect"}
                  disabled={busy() !== null}
                  onPress={() => void disconnect()}
                />
              </If>
            </View>
          )}
        </Loaded>
      </If>
    </View>
  );
}

/** Addresses told about every confirmed payment and refund. */
export function PaymentHooks() {
  const hooks = resource(async () => (await requireApi().commerce.paymentHooks()).hooks);
  const name = signal("");
  const url = signal("");
  const events = signal<PaymentHookEvent[]>([...EVENTS]);
  const secret = signal<string | null>(null);
  const { busy, message, run } = requests();
  const ready = () => name().trim() !== "" && url().trim() !== "" && events().length > 0;

  const create = () =>
    run("create", async () => {
      const hook = await requireApi().commerce.createPaymentHook({
        name: name().trim(),
        url: url().trim(),
        events: events(),
      });
      secret.set(hook.secret ?? null);
      name.set("");
      url.set("");
      void hooks.refetch();
      return null;
    });

  return (
    <View class="gap-4">
      <SectionTitle>{t("settings.hooks.title")}</SectionTitle>
      <Text class="px-1 text-sm text-muted-foreground">{t("settings.hooks.help")}</Text>
      <Loaded value={hooks()} error={hooks.error()} onRetry={hooks.refetch}>
        {(list) => (
          <If when={list().length > 0}>
            <View class="gap-3">
              <Each of={list()} key={(hook) => hook.id}>
                {(hook) => <HookCard hook={hook()} onChanged={() => void hooks.refetch()} />}
              </Each>
            </View>
          </If>
        )}
      </Loaded>
      <If
        when={secret()}
        else={
          <Card class="gap-3 p-4">
            <Text class="text-base font-semibold text-foreground">{t("settings.hooks.add")}</Text>
            <Field
              testID="hook-new-name"
              label={t("settings.counter.name")}
              value={name()}
              onChange={(value) => name.set(value)}
              maxLength={60}
            />
            <Field
              testID="hook-new-url"
              label={t("settings.hooks.url")}
              hint={t("settings.hooks.urlHelp")}
              value={url()}
              onChange={(value) => {
                url.set(value);
                message.set(null);
              }}
              placeholder="https://"
              keyboardType="url"
              autoCapitalize="none"
              maxLength={2000}
            />
            <View class="-mx-4">
              <Each of={EVENTS}>
                {(event) => (
                  <Toggle
                    testID={`hook-new-${event()}`}
                    label={EVENT_LABEL[event()]()}
                    checked={events().includes(event())}
                    disabled={busy() !== null}
                    onChange={(checked) =>
                      events.set(
                        EVENTS.filter((item) =>
                          item === event() ? checked : events().includes(item),
                        ),
                      )
                    }
                  />
                )}
              </Each>
            </View>
            <If when={message()}>{(m) => <Banner message={m()} />}</If>
            <ActionButton
              testID="hook-new-add"
              label={t("settings.hooks.add")}
              busy={busy() === "create"}
              disabled={!ready()}
              onPress={() => void create()}
            />
          </Card>
        }
      >
        {(value) => <Secret value={value()} onSaved={() => secret.set(null)} />}
      </If>
    </View>
  );
}

function deliveryState(delivery: PaymentHook["deliveries"][number]): string {
  const state =
    delivery.status === "delivered"
      ? t("settings.hooks.delivered")
      : delivery.status === "failed"
        ? t("settings.hooks.failed")
        : delivery.attempts > 0
          ? t("settings.hooks.retrying")
          : t("settings.hooks.pending");
  return delivery.responseStatus ? `${state} (${delivery.responseStatus})` : state;
}

function HookCard(props: { hook: PaymentHook; onChanged: () => void }) {
  const id = () => props.hook.id;
  const open = signal(false);
  const secret = signal<string | null>(null);
  const { busy, message, run } = requests();

  const update = (name: string, change: { enabled: boolean } | { rotateSecret: true }) =>
    run(name, async () => {
      const result = await requireApi().commerce.updatePaymentHook(id(), change);
      if (result.secret) secret.set(result.secret);
      props.onChanged();
      return null;
    });

  async function remove() {
    if (
      !(await confirm(
        t("settings.hooks.deleteTitle", { name: props.hook.name }),
        t("settings.hooks.deleteHelp"),
        t("settings.hooks.delete"),
      ))
    )
      return;
    await run("delete", async () => {
      await requireApi().commerce.deletePaymentHook(id());
      props.onChanged();
      return null;
    });
  }

  return (
    <Card>
      <Toggle
        testID={`hook-${id()}-enabled`}
        label={props.hook.name}
        hint={`${hostOf(props.hook.url)} · ${props.hook.events.map((event) => EVENT_LABEL[event]()).join(" · ")}`}
        checked={props.hook.enabled}
        disabled={busy() !== null}
        onChange={(enabled) => void update("enabled", { enabled })}
      />
      <View class="gap-3 px-4 pb-4">
        <If when={secret()}>
          {(value) => <Secret value={value()} onSaved={() => secret.set(null)} />}
        </If>
        <If when={message()}>{(m) => <Banner message={m()} />}</If>
        <ActionButton
          testID={`hook-${id()}-test`}
          tone="secondary"
          label={t("settings.hooks.test")}
          busy={busy() === "test"}
          disabled={busy() !== null}
          onPress={() =>
            void run("test", async () =>
              testMessage(await requireApi().commerce.testPaymentHook(id())),
            )
          }
        />
        <ActionButton
          testID={`hook-${id()}-more`}
          tone="ghost"
          label={t(open() ? "settings.hooks.less" : "settings.hooks.more")}
          onPress={() => open.set(!open())}
        />
        <If when={open()}>
          <Text class="text-sm font-medium text-foreground">{t("settings.hooks.deliveries")}</Text>
          <If
            when={props.hook.deliveries.length > 0}
            else={
              <Text class="text-sm text-muted-foreground">{t("settings.hooks.noDeliveries")}</Text>
            }
          >
            <Each of={props.hook.deliveries}>
              {(delivery, index) => (
                <View class="gap-2">
                  <If when={index() > 0}>
                    <Divider />
                  </If>
                  <Text class="text-sm text-foreground">
                    {EVENT_LABEL[delivery().event]()} · {deliveryState(delivery())}
                  </Text>
                  <Text class="text-sm text-muted-foreground">
                    {formatDateTime(delivery().createdAt, displayLocale(), timeZone())}
                  </Text>
                  <If when={delivery().status !== "delivered" && delivery().attempts > 0}>
                    <ActionButton
                      testID={`hook-delivery-${delivery().id}-retry`}
                      tone="ghost"
                      label={t("settings.hooks.retry")}
                      busy={busy() === delivery().id}
                      disabled={busy() !== null}
                      onPress={() =>
                        void run(delivery().id, async () => {
                          await requireApi().commerce.retryPaymentHook(id(), delivery().id);
                          props.onChanged();
                          return null;
                        })
                      }
                    />
                  </If>
                </View>
              )}
            </Each>
          </If>
          <ActionButton
            testID={`hook-${id()}-rotate`}
            tone="ghost"
            label={t("settings.hooks.rotate")}
            busy={busy() === "rotate"}
            disabled={busy() !== null}
            onPress={() => void update("rotate", { rotateSecret: true })}
          />
          <ActionButton
            testID={`hook-${id()}-delete`}
            tone="danger"
            label={t("settings.hooks.delete")}
            busy={busy() === "delete"}
            disabled={busy() !== null}
            onPress={() => void remove()}
          />
        </If>
      </View>
    </Card>
  );
}
