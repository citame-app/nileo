import { Picker, openUrl, platform } from "nsh";
import { LocalCertificate } from "citame-fcm";
import { account } from "../../auth/session";
import { ActionButton } from "../../ui/kit";
import { toBase64 } from "../clients/Photos";
/**
 * Invoicing (VeriFactu, Spain): whether every settled receipt gets a numbered invoice, who
 * issues them and the series they are numbered in. Whoever sells reads it; only the owner
 * changes it. The tax id is fixed once invoices were issued with it.
 */
import {
  type FiscalSettings,
  type UpdateFiscalSettings,
  updateFiscalSettingsSchema,
} from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { Card, failureText, Pill, SectionTitle, Segmented } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  Banner,
  Body,
  confirm,
  Field,
  Loaded,
  type Message,
  SaveBar,
  SettingsPage,
  WebOnly,
} from "./parts";

type Form = UpdateFiscalSettings;
type Errors = Partial<Record<keyof Form, string>>;

const toForm = (s: FiscalSettings): Form => ({
  enabled: s.enabled,
  legalName: s.legalName,
  taxId: s.taxId,
  address: s.address,
  simplifiedSeries: s.simplifiedSeries,
  fullSeries: s.fullSeries,
  rectifyingSeries: s.rectifyingSeries,
  environment: s.environment,
});

const ERROR: Partial<Record<keyof Form, () => string>> = {
  legalName: () => t("settings.fiscal.legalNameRequired"),
  taxId: () => t("settings.fiscal.taxIdInvalid"),
  address: () => t("settings.fiscal.addressRequired"),
  simplifiedSeries: () => t("settings.fiscal.seriesInvalid"),
  fullSeries: () => t("settings.fiscal.seriesInvalid"),
  rectifyingSeries: () => t("settings.fiscal.seriesInvalid"),
};

export function Fiscal() {
  const settings = resource(() => requireApi().fiscal.settings());
  const password = signal("");
  async function pickCertificate() {
    const current = settings();
    if (!current || busy() || current.certificate === undefined) return;
    const api = requireApi();
    busy.set(true);
    message.set(null);
    try {
      const [file] = await Picker.pickFiles({
        filters: [{ name: t("settings.fiscal.cert"), extensions: ["p12", "pfx"] }],
        maxSize: 262144,
      });
      if (!file) return;
      if (file.status !== "read" || !file.file) throw Error();
      if (
        current.certificate &&
        !(await confirm(
          t("settings.fiscal.replace"),
          t("settings.fiscal.certHint"),
          t("settings.fiscal.replace"),
        ))
      )
        return;
      const bytes = new Uint8Array(await file.file.arrayBuffer());
      if (!bytes.length || bytes.length > 262144) throw Error();
      const certificate = await api.fiscal.importCertificate(
        toBase64(bytes),
        password(),
        current.certificate?.fingerprint ?? null,
      );
      settings.mutate({ ...current, certificate });
      message.set({ text: t("settings.fiscal.certSaved"), tone: "success" });
    } catch {
      message.set({ text: t("settings.fiscal.certError"), tone: "danger" });
    } finally {
      password.set("");
      busy.set(false);
    }
  }
  async function certificateAction(local: boolean) {
    try {
      if (local) {
        if (
          await confirm(
            t("settings.fiscal.local"),
            t("settings.fiscal.localHint"),
            t("settings.fiscal.local"),
          )
        )
          await LocalCertificate.verify();
      } else {
        const server = account()?.server;
        if (
          !server?.startsWith("https://") ||
          !(await openUrl(server + "/certificate-transfer.html#transfer")).opened
        )
          throw Error();
      }
    } catch {
      message.set({ text: t("settings.fiscal.certError"), tone: "danger" });
    }
  }
  const edits = signal<Partial<Form>>({});
  const errors = signal<Errors>({});
  const busy = signal(false);
  const message = signal<Message | null>(null);

  const form = (): Form | null => {
    const s = settings();
    return s ? { ...toForm(s), ...edits() } : null;
  };
  const dirty = () => {
    const s = settings();
    return !!s && JSON.stringify(form()) !== JSON.stringify(toForm(s));
  };
  const editable = () => settings()?.canManage === true;
  const taxIdLocked = () => {
    const s = settings();
    return !!s && s.invoicesIssued > 0 && s.taxId.length > 0;
  };

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    edits.set({ ...edits(), [key]: value });
    errors.set({});
    message.set(null);
  }

  function discard() {
    edits.set({});
    errors.set({});
    message.set(null);
  }

  async function save() {
    const base = settings();
    const current = form();
    if (!base || !current || busy() || !editable()) return;
    const parsed = updateFiscalSettingsSchema.safeParse(current);
    if (!parsed.success) {
      const found: Errors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof Form | undefined;
        if (key && !found[key]) found[key] = ERROR[key]?.() ?? t("settings.checkFields");
      }
      // Two series with one code are reported on the second.
      if (
        new Set(
          [current.simplifiedSeries, current.fullSeries, current.rectifyingSeries].map((s) =>
            s.trim().toUpperCase(),
          ),
        ).size < 3
      )
        found.fullSeries = t("settings.fiscal.seriesRepeated");
      errors.set(found);
      message.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    if (parsed.data.enabled && !base.enabled) {
      const ok = await confirm(
        t("settings.fiscal.enableTitle"),
        t("settings.fiscal.enableMessage"),
        t("settings.fiscal.enable"),
      );
      if (!ok) return;
    }
    busy.set(true);
    message.set(null);
    try {
      const saved = await requireApi().fiscal.saveSettings(parsed.data);
      settings.mutate(saved);
      edits.set({});
      message.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      busy.set(false);
    }
  }

  return (
    <SettingsPage testID="settings-fiscal" title={t("settings.fiscal.title")} dirty={dirty()}>
      <Loaded value={settings()} error={settings.error()} onRetry={settings.refetch}>
        {(data) => (
          <Body>
            <Text class="px-1 text-sm text-muted-foreground">{t("settings.fiscal.lead")}</Text>
            <View class="flex-row flex-wrap gap-2">
              <Pill
                label={data().enabled ? t("settings.fiscal.on") : t("settings.fiscal.off")}
                tone={data().enabled ? "success" : "neutral"}
              />
              <Pill label={t("settings.fiscal.issued", { count: data().invoicesIssued })} />
            </View>
            <If when={!editable()}>
              <Banner message={{ text: t("settings.fiscal.readOnly"), tone: "info" }} />
            </If>

            <Card>
              <Toggle
                testID="fiscal-enabled"
                label={t("settings.fiscal.enabled")}
                hint={t("settings.fiscal.enabledHint")}
                checked={form()?.enabled ?? false}
                disabled={!editable()}
                onChange={(checked) => set("enabled", checked)}
              />
            </Card>

            <View>
              <SectionTitle>{t("settings.fiscal.issuer")}</SectionTitle>
              <Card class="gap-4 p-4">
                <Field
                  testID="fiscal-legal-name"
                  label={t("settings.fiscal.legalName")}
                  value={form()?.legalName ?? ""}
                  onChange={(value) => set("legalName", value)}
                  error={errors().legalName}
                  readonly={!editable()}
                  maxLength={120}
                />
                <Field
                  testID="fiscal-tax-id"
                  label={t("settings.fiscal.taxId")}
                  value={form()?.taxId ?? ""}
                  onChange={(value) => set("taxId", value)}
                  error={errors().taxId}
                  hint={taxIdLocked() ? t("settings.fiscal.taxIdLocked") : undefined}
                  readonly={!editable() || taxIdLocked()}
                  autoCapitalize="characters"
                  maxLength={20}
                />
                <Field
                  testID="fiscal-address"
                  label={t("settings.fiscal.address")}
                  value={form()?.address ?? ""}
                  onChange={(value) => set("address", value)}
                  error={errors().address}
                  readonly={!editable()}
                  multiline
                  maxLength={300}
                />
              </Card>
            </View>

            <View>
              <SectionTitle>{t("settings.fiscal.series")}</SectionTitle>
              <Card class="gap-4 p-4">
                <Text class="text-sm text-muted-foreground">{t("settings.fiscal.seriesHint")}</Text>
                <Field
                  testID="fiscal-simplified"
                  label={t("settings.fiscal.simplified")}
                  value={form()?.simplifiedSeries ?? ""}
                  onChange={(value) => set("simplifiedSeries", value.toUpperCase())}
                  error={errors().simplifiedSeries}
                  readonly={!editable()}
                  autoCapitalize="characters"
                  maxLength={6}
                />
                <Field
                  testID="fiscal-full"
                  label={t("settings.fiscal.full")}
                  value={form()?.fullSeries ?? ""}
                  onChange={(value) => set("fullSeries", value.toUpperCase())}
                  error={errors().fullSeries}
                  readonly={!editable()}
                  autoCapitalize="characters"
                  maxLength={6}
                />
                <Field
                  testID="fiscal-rectifying"
                  label={t("settings.fiscal.rectifying")}
                  value={form()?.rectifyingSeries ?? ""}
                  onChange={(value) => set("rectifyingSeries", value.toUpperCase())}
                  error={errors().rectifyingSeries}
                  readonly={!editable()}
                  autoCapitalize="characters"
                  maxLength={6}
                />
              </Card>
            </View>

            <View>
              <SectionTitle>{t("settings.fiscal.environment")}</SectionTitle>
              <If
                when={editable()}
                else={
                  <Text class="px-1 text-base text-foreground">
                    {t(`settings.fiscal.environment.${data().environment}`)}
                  </Text>
                }
              >
                <Segmented<Form["environment"]>
                  options={[
                    { value: "test", label: t("settings.fiscal.environment.test") },
                    { value: "production", label: t("settings.fiscal.environment.production") },
                  ]}
                  value={form()?.environment ?? "test"}
                  onChange={(value) => set("environment", value)}
                />
              </If>
            </View>

            <WebOnly text={t("settings.fiscal.submission")} />
            <If when={editable() && data().certificate !== undefined}>
              <SectionTitle>{t("settings.fiscal.cert")}</SectionTitle>
              <Text class="text-sm text-muted-foreground">{t("settings.fiscal.certHint")}</Text>
              <If when={data().certificateExternal}>
                <Text class="text-sm text-muted-foreground">{t("settings.fiscal.external")}</Text>
              </If>
              <If when={data().certificate}>
                {(cert) => (
                  <Text class="text-sm text-foreground">
                    {t("settings.fiscal.expires")} {cert().expires.slice(0, 10)} ·{" "}
                    {cert().fingerprint.slice(-17)}
                  </Text>
                )}
              </If>
              <If when={!data().certificateExternal}>
                <If when={platform.os === "android"}>
                  <ActionButton
                    testID="certificate-local"
                    tone="secondary"
                    label={t("settings.fiscal.local")}
                    onPress={() => void certificateAction(true)}
                  />
                </If>
                <If when={account()?.server.startsWith("https://")}>
                  <ActionButton
                    testID="certificate-transfer"
                    tone="secondary"
                    label={t("settings.fiscal.transfer")}
                    onPress={() => void certificateAction(false)}
                  />
                </If>
                <Field
                  testID="certificate-password"
                  label={t("settings.fiscal.password")}
                  value={password()}
                  masked
                  autoCapitalize="none"
                  onChange={(v) => password.set(v)}
                />
                <ActionButton
                  testID="certificate-upload"
                  tone="secondary"
                  busy={busy()}
                  label={
                    data().certificate
                      ? t("settings.fiscal.replace")
                      : t("settings.fiscal.importCert")
                  }
                  onPress={() => void pickCertificate()}
                />
              </If>
            </If>

            <If when={editable()}>
              <SaveBar
                testID="fiscal"
                dirty={dirty()}
                busy={busy()}
                message={message()}
                onSave={() => void save()}
                onDiscard={discard}
              />
            </If>
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}
