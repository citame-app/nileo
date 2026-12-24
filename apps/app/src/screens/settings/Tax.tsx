/**
 * The salon's tax (owner): the regime of its territory (IVA, IGIC in the Canary Islands, IPSI in
 * Ceuta and Melilla) and the default rates of services and products, which follow the regime.
 * Saved against the reviewed revision of the salon settings.
 */
import { TAX_REGIMES, type TaxRegime } from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions } from "../../data/workspace";
import {
  editorRates,
  ratePercent,
  type TaxForm,
  taxChanges,
  taxFormOf,
  taxFormWithRegime,
} from "../../tax";
import { Card, EmptyState, failureText, SectionTitle, Segmented } from "../../ui/kit";
import { Chip } from "../catalog/shared";
import { Body, Loaded, type Message, SaveBar, SettingsPage } from "./parts";
import { loadSalonSettings, saveSalonSettings } from "./salon";

type Form = TaxForm;

export function Tax() {
  const owner = () => permissions()?.manageSettings === true;
  const salon = resource(
    () => (owner() ? 1 : null),
    () => loadSalonSettings(),
  );
  const edits = signal<Partial<Form>>({});
  const busy = signal(false);
  const message = signal<Message | null>(null);

  const initial = (): Form | null => {
    const s = salon();
    return s ? taxFormOf(s) : null;
  };
  const form = (): Form | null => {
    const base = initial();
    return base ? { ...base, ...edits() } : null;
  };
  const dirty = () => {
    const base = initial();
    const current = form();
    return !!base && !!current && Object.keys(taxChanges(base, current)).length > 0;
  };

  function set(patch: Partial<Form>) {
    edits.set({ ...edits(), ...patch });
    message.set(null);
  }

  async function save() {
    const s = salon();
    const base = initial();
    const current = form();
    if (!s || !base || !current || busy()) return;
    const changes = taxChanges(base, current);
    if (!Object.keys(changes).length) return;
    busy.set(true);
    message.set(null);
    try {
      const saved = await saveSalonSettings(s.revision, changes);
      salon.mutate({ ...s, ...saved });
      edits.set({});
      message.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        edits.set({});
        salon.refetch();
      }
    } finally {
      busy.set(false);
    }
  }

  const rateChips = (key: "serviceRate" | "productRate", testID: string) => {
    const current = form();
    if (!current) return null;
    return (
      <View class="flex-row flex-wrap gap-2">
        <Each of={editorRates(current.regime, current[key])}>
          {(rate) => (
            <Chip
              testID={`${testID}-${rate()}`}
              label={t("settings.tax.rate", { rate: ratePercent(rate(), displayLocale()) })}
              selected={form()?.[key] === rate()}
              disabled={busy()}
              onPress={() => set({ [key]: rate() })}
            />
          )}
        </Each>
      </View>
    );
  };

  return (
    <SettingsPage testID="settings-tax" title={t("settings.tax.title")} dirty={dirty()}>
      <If when={owner()} else={<EmptyState title={t("settings.tax.ownerOnly")} />}>
        <Loaded value={salon()} error={salon.error()} onRetry={salon.refetch}>
          {() => (
            <Body>
              <Text class="px-1 text-sm text-muted-foreground">{t("settings.tax.help")}</Text>
              <SectionTitle>{t("settings.tax.regime")}</SectionTitle>
              <Segmented<TaxRegime>
                options={TAX_REGIMES.map((value) => ({
                  value,
                  label: t(`settings.tax.regime.${value}`),
                }))}
                value={form()?.regime ?? "iva"}
                onChange={(regime) => {
                  const current = form();
                  if (current) set(taxFormWithRegime(current, regime));
                }}
              />
              <Text class="px-1 text-sm text-muted-foreground">
                {t(`settings.tax.regimeHint.${form()?.regime ?? "iva"}`)}
              </Text>
              <SectionTitle>{t("settings.tax.serviceDefault")}</SectionTitle>
              <Card class="p-4">{rateChips("serviceRate", "tax-service")}</Card>
              <SectionTitle>{t("settings.tax.productDefault")}</SectionTitle>
              <Card class="p-4">{rateChips("productRate", "tax-product")}</Card>
              <Text class="px-1 text-sm text-muted-foreground">
                {t("settings.tax.defaultsHelp")}
              </Text>
              <SaveBar
                testID="tax-settings"
                dirty={dirty()}
                busy={busy()}
                message={message()}
                onSave={() => void save()}
                onDiscard={() => {
                  edits.set({});
                  message.set(null);
                }}
              />
            </Body>
          )}
        </Loaded>
      </If>
    </SettingsPage>
  );
}
