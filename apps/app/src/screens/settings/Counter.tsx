/**
 * The counter (owner): the tip field on or off and the footer printed on receipts and invoices
 * (salon settings, saved against the reviewed revision), and the payment methods the till offers:
 * the built-in cash and card renamed or turned off, and the salon's own (a transfer, Bizum at the
 * counter…) of kind cash, card or other. Cash drawers: how many may be open at once and whether
 * each professional opens and counts their own. A method can be connected to the device that
 * charges it, and other systems can be told about every payment.
 */
import {
  type CounterMethodKind,
  type CounterPaymentMethod,
  RECEIPT_FOOTER_MAX,
} from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { ActionButton, Card, Divider, failureText, SectionTitle, Segmented } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { PaymentHooks, TerminalConnection } from "./PaymentConnections";
import { Banner, Body, Field, Loaded, type Message, SaveBar, SettingsPage } from "./parts";
import { loadSalonSettings, saveSalonSettings } from "./salon";

const KINDS: readonly CounterMethodKind[] = ["cash", "card", "other"];
/** Most cash drawers the API lets be open at once. */
const MAX_DRAWERS = 20;

/** The name a method shows: its own, else the built-in one's. */
export function counterMethodName(method: CounterPaymentMethod): string {
  if (method.name) return method.name;
  return method.builtin === "cash" ? t("settings.counter.cash") : t("settings.counter.card");
}

/** The rename to send for a typed name: null restores a built-in's own name; undefined, nothing. */
export function renamedTo(
  method: CounterPaymentMethod,
  typed: string,
  builtinName: string,
): string | null | undefined {
  const name = typed.trim();
  const next = method.builtin && (!name || name === builtinName) ? null : name;
  if (next === "") return undefined;
  return next === (method.name ?? null) ? undefined : next;
}

export function Counter() {
  const salon = resource(() => loadSalonSettings());
  const methods = resource(async () => (await requireApi().commerce.counterMethods()).methods);
  const tips = signal<boolean | null>(null);
  const footer = signal<string | null>(null);
  const maxDrawers = signal<number | null>(null);
  const perStaff = signal<boolean | null>(null);
  const busy = signal(false);
  const message = signal<Message | null>(null);

  const tipsValue = () => tips() ?? salon()?.tipsEnabled ?? true;
  const footerValue = () => footer() ?? salon()?.receiptFooter ?? "";
  const maxDrawersValue = () => maxDrawers() ?? salon()?.maxOpenCashDrawers ?? 1;
  const perStaffValue = () => perStaff() ?? salon()?.cashDrawerPerStaff ?? false;
  const dirty = () => {
    const s = salon();
    if (!s) return false;
    return (
      tipsValue() !== (s.tipsEnabled ?? true) ||
      footerValue() !== (s.receiptFooter ?? "") ||
      maxDrawersValue() !== (s.maxOpenCashDrawers ?? 1) ||
      perStaffValue() !== (s.cashDrawerPerStaff ?? false)
    );
  };
  const reset = () => {
    tips.set(null);
    footer.set(null);
    maxDrawers.set(null);
    perStaff.set(null);
  };

  async function save() {
    const base = salon();
    if (!base || busy()) return;
    const changes = {
      ...(tipsValue() !== (base.tipsEnabled ?? true) ? { tipsEnabled: tipsValue() } : {}),
      ...(footerValue() !== (base.receiptFooter ?? "")
        ? { receiptFooter: footerValue().trim() || null }
        : {}),
      ...(maxDrawersValue() !== (base.maxOpenCashDrawers ?? 1)
        ? { maxOpenCashDrawers: maxDrawersValue() }
        : {}),
      ...(perStaffValue() !== (base.cashDrawerPerStaff ?? false)
        ? { cashDrawerPerStaff: perStaffValue() }
        : {}),
    };
    if (!Object.keys(changes).length) return;
    busy.set(true);
    message.set(null);
    try {
      const saved = await saveSalonSettings(base.revision, changes);
      salon.mutate({ ...base, ...saved, generation: base.generation });
      reset();
      message.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        reset();
        salon.refetch();
      }
    } finally {
      busy.set(false);
    }
  }

  return (
    <SettingsPage testID="settings-counter" title={t("settings.counter.title")} dirty={dirty()}>
      <Loaded value={salon()} error={salon.error()} onRetry={salon.refetch}>
        {() => (
          <Body>
            <Card>
              <Toggle
                testID="counter-tips"
                label={t("settings.counter.tips")}
                hint={t("settings.counter.tipsHelp")}
                checked={tipsValue()}
                disabled={busy()}
                onChange={(checked) => {
                  tips.set(checked);
                  message.set(null);
                }}
              />
            </Card>
            <Field
              testID="counter-footer"
              label={t("settings.counter.footer")}
              hint={t("settings.counter.footerHelp")}
              value={footerValue()}
              onChange={(value) => {
                footer.set(value);
                message.set(null);
              }}
              multiline
              maxLength={RECEIPT_FOOTER_MAX}
              autoCapitalize="sentences"
            />
            <SectionTitle>{t("settings.counter.drawers")}</SectionTitle>
            <Card class="gap-3 p-4">
              <Text class="text-sm font-medium text-foreground">
                {t("settings.counter.maxDrawers")}
              </Text>
              <View class="flex-row items-center gap-3">
                <ActionButton
                  testID="counter-drawers-less"
                  tone="secondary"
                  label="−"
                  disabled={busy() || maxDrawersValue() <= 1}
                  onPress={() => {
                    maxDrawers.set(Math.max(1, maxDrawersValue() - 1));
                    message.set(null);
                  }}
                />
                <Text
                  testID="counter-drawers-value"
                  class="min-w-10 text-center text-xl font-semibold text-foreground"
                >
                  {String(maxDrawersValue())}
                </Text>
                <ActionButton
                  testID="counter-drawers-more"
                  tone="secondary"
                  label="+"
                  disabled={busy() || maxDrawersValue() >= MAX_DRAWERS}
                  onPress={() => {
                    maxDrawers.set(Math.min(MAX_DRAWERS, maxDrawersValue() + 1));
                    message.set(null);
                  }}
                />
              </View>
              <Text class="text-sm text-muted-foreground">
                {t("settings.counter.maxDrawersHelp")}
              </Text>
            </Card>
            <Card>
              <Toggle
                testID="counter-drawer-per-staff"
                label={t("settings.counter.drawerPerStaff")}
                hint={t("settings.counter.drawerPerStaffHelp")}
                checked={perStaffValue()}
                disabled={busy()}
                onChange={(checked) => {
                  perStaff.set(checked);
                  message.set(null);
                }}
              />
            </Card>
            <SaveBar
              testID="counter-settings"
              dirty={dirty()}
              busy={busy()}
              message={message()}
              onSave={() => void save()}
              onDiscard={() => {
                reset();
                message.set(null);
              }}
            />

            <SectionTitle>{t("settings.counter.methods")}</SectionTitle>
            <Text class="px-1 text-sm text-muted-foreground">
              {t("settings.counter.methodsHelp")}
            </Text>
            <Loaded value={methods()} error={methods.error()} onRetry={methods.refetch}>
              {(list) => (
                <View class="gap-4">
                  <Card>
                    <Each of={list()} key={(method) => method.id}>
                      {(method, index) => (
                        <View>
                          <If when={index() > 0}>
                            <Divider />
                          </If>
                          <MethodRow method={method()} onChanged={() => void methods.refetch()} />
                        </View>
                      )}
                    </Each>
                  </Card>
                  <NewMethod onCreated={() => void methods.refetch()} />
                </View>
              )}
            </Loaded>
            <PaymentHooks />
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}

function MethodRow(props: { method: CounterPaymentMethod; onChanged: () => void }) {
  const builtinName = () =>
    props.method.builtin === "cash"
      ? t("settings.counter.cash")
      : props.method.builtin
        ? t("settings.counter.card")
        : "";
  const typed = signal(counterMethodName(props.method));
  const busy = signal(false);
  const message = signal<Message | null>(null);
  const rename = () => renamedTo(props.method, typed(), builtinName());

  async function update(changes: { name?: string | null; enabled?: boolean }) {
    if (busy()) return;
    busy.set(true);
    message.set(null);
    try {
      const saved = await requireApi().commerce.updateCounterMethod(props.method.id, changes);
      if (changes.name !== undefined) typed.set(counterMethodName(saved));
      Haptics.notification("success");
      props.onChanged();
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      busy.set(false);
    }
  }

  return (
    <View testID={`counter-method-${props.method.id}`} class="gap-3 py-2">
      <Toggle
        testID={`counter-method-${props.method.id}-enabled`}
        label={counterMethodName(props.method)}
        hint={t(`settings.counter.kind.${props.method.kind}`)}
        checked={props.method.enabled}
        disabled={busy()}
        onChange={(enabled) => void update({ enabled })}
      />
      <View class="gap-3 px-4 pb-2">
        <Field
          testID={`counter-method-${props.method.id}-name`}
          label={t("settings.counter.name")}
          value={typed()}
          onChange={(value) => {
            typed.set(value);
            message.set(null);
          }}
          maxLength={60}
        />
        <If when={rename() !== undefined}>
          <ActionButton
            testID={`counter-method-${props.method.id}-rename`}
            tone="secondary"
            label={t("settings.counter.rename")}
            busy={busy()}
            onPress={() => void update({ name: rename() ?? null })}
          />
        </If>
        <If when={message()}>{(m) => <Banner message={m()} />}</If>
        <If when={props.method.enabled}>
          <TerminalConnection method={props.method} onChanged={props.onChanged} />
        </If>
      </View>
    </View>
  );
}

function NewMethod(props: { onCreated: () => void }) {
  const name = signal("");
  const kind = signal<CounterMethodKind>("other");
  const busy = signal(false);
  const message = signal<Message | null>(null);

  async function create() {
    const trimmed = name().trim();
    if (!trimmed || busy()) return;
    busy.set(true);
    message.set(null);
    try {
      await requireApi().commerce.createCounterMethod({ name: trimmed, kind: kind() });
      name.set("");
      Haptics.notification("success");
      props.onCreated();
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      busy.set(false);
    }
  }

  return (
    <Card class="gap-3 p-4">
      <Text class="text-base font-semibold text-foreground">{t("settings.counter.add")}</Text>
      <Field
        testID="counter-new-name"
        label={t("settings.counter.name")}
        value={name()}
        onChange={(value) => {
          name.set(value);
          message.set(null);
        }}
        maxLength={60}
      />
      <Text class="text-sm font-medium text-foreground">{t("settings.counter.kind")}</Text>
      <Segmented<CounterMethodKind>
        options={KINDS.map((value) => ({ value, label: t(`settings.counter.short.${value}`) }))}
        value={kind()}
        onChange={(value) => kind.set(value)}
      />
      <Text class="text-sm text-muted-foreground">{t(`settings.counter.kind.${kind()}`)}</Text>
      <If when={message()}>{(m) => <Banner message={m()} />}</If>
      <ActionButton
        testID="counter-new-add"
        label={t("settings.counter.add")}
        busy={busy()}
        disabled={!name().trim()}
        onPress={() => void create()}
      />
    </Card>
  );
}
