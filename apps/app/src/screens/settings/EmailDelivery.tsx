/**
 * How the salon's emails leave: through the Nileo server, the salon's own Gmail, Resend or
 * SMTP account, or not at all. Saved against the revision shown; a test email checks it.
 */
import {
  type EmailDeliveryProvider,
  type EmailDeliverySettings,
  emailDeliveryInputSchema,
} from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { me } from "../../data/workspace";
import {
  ActionButton,
  Card,
  Divider,
  failureText,
  Row,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import {
  Banner,
  Body,
  Field,
  Loaded,
  type Message,
  parseWhole,
  SaveBar,
  SettingsPage,
} from "./parts";

type Provider = EmailDeliveryProvider["provider"];
const PROVIDERS: Provider[] = ["inherit", "gmail", "resend", "smtp", "disabled"];
const HTTP_PROVIDERS = PROVIDERS.filter((provider) => provider !== "smtp" && provider !== "gmail");

interface Form {
  provider: Provider;
  fromName: string;
  fromEmail: string;
  host: string;
  port: string;
  encryption: "tls" | "starttls";
  username: string;
  secret: string;
}

function toForm(s: EmailDeliverySettings): Form {
  const settings = s.settings;
  return {
    provider: settings.provider,
    fromName: "fromName" in settings ? settings.fromName : "",
    fromEmail: "fromEmail" in settings ? settings.fromEmail : "",
    host: settings.provider === "smtp" ? settings.host : "",
    port: settings.provider === "smtp" ? String(settings.port) : "587",
    encryption: settings.provider === "smtp" ? settings.encryption : "starttls",
    username: settings.provider === "smtp" ? settings.username : "",
    secret: "",
  };
}

const sends = (provider: Provider) => provider !== "inherit" && provider !== "disabled";

export function EmailDelivery() {
  const settings = resource(() => requireApi().admin.emailDelivery.get());
  const edits = signal<Partial<Form>>({});
  const invalid = signal(false);
  const busy = signal<"save" | "test" | null>(null);
  const message = signal<Message | null>(null);

  const form = (): Form | null => {
    const s = settings();
    return s ? { ...toForm(s), ...edits() } : null;
  };
  const dirty = () => {
    const s = settings();
    return !!s && JSON.stringify(form()) !== JSON.stringify(toForm(s));
  };
  const needsSecret = () => {
    const s = settings();
    const current = form();
    if (!s || !current || !sends(current.provider)) return false;
    return !s.hasSecret || current.provider !== s.settings.provider;
  };
  const canTest = () => {
    const s = settings();
    if (!s || dirty()) return false;
    return (
      sends(s.settings.provider) || (s.settings.provider === "inherit" && s.serverEmailEnabled)
    );
  };

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    edits.set({ ...edits(), [key]: value });
    invalid.set(false);
    message.set(null);
  }

  const providerLabel = (provider: Provider) => t(`settings.email.provider.${provider}`);

  async function save() {
    const base = settings();
    const current = form();
    if (!base || !current || busy()) return;
    const port = parseWhole(current.port);
    const sender = { fromName: current.fromName.trim(), fromEmail: current.fromEmail.trim() };
    const provider: unknown =
      current.provider === "smtp"
        ? {
            provider: "smtp",
            ...sender,
            host: current.host.trim(),
            port: port ?? 0,
            encryption: current.encryption,
            username: current.username.trim(),
          }
        : sends(current.provider)
          ? { provider: current.provider, ...sender }
          : { provider: current.provider };
    const secret = current.secret.trim();
    const parsed = emailDeliveryInputSchema.safeParse({
      revision: base.revision,
      settings: provider,
      ...(sends(current.provider) && secret ? { secret } : {}),
    });
    if (!parsed.success || (needsSecret() && !secret)) {
      invalid.set(true);
      message.set({ text: t("settings.email.invalid"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    busy.set("save");
    message.set(null);
    try {
      const saved = await requireApi().admin.emailDelivery.save(parsed.data);
      settings.mutate(saved);
      edits.set({});
      message.set({ text: t("settings.saved"), tone: "success" });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "conflict") {
        edits.set({});
        settings.refetch();
      }
    } finally {
      busy.set(null);
    }
  }

  async function test() {
    const base = settings();
    if (!base || busy()) return;
    busy.set("test");
    message.set(null);
    try {
      await requireApi().admin.emailDelivery.test(base.revision);
      message.set({
        text: t("settings.email.testSent", { email: me()?.user.email ?? "" }),
        tone: "success",
      });
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({
        text: `${t("settings.email.testFailed")} ${failureText(error)}`,
        tone: "danger",
      });
      if (failureKind(error) === "conflict") settings.refetch();
    } finally {
      busy.set(null);
    }
  }

  return (
    <SettingsPage testID="settings-email" title={t("settings.email.title")} dirty={dirty()}>
      <Loaded value={settings()} error={settings.error()} onRetry={settings.refetch}>
        {(data) => (
          <Body>
            <Text class="px-1 text-sm text-muted-foreground">{t("settings.email.lead")}</Text>
            <View>
              <SectionTitle>{t("settings.email.how")}</SectionTitle>
              <Card>
                <Each of={data().smtpAvailable === false ? HTTP_PROVIDERS : PROVIDERS}>
                  {(provider, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`email-provider-${provider()}`}
                        title={providerLabel(provider())}
                        subtitle={t(`settings.email.providerHint.${provider()}`)}
                        selected={form()?.provider === provider()}
                        onPress={() => set("provider", provider())}
                      />
                    </View>
                  )}
                </Each>
              </Card>
              <If when={form()?.provider === "inherit" && !data().serverEmailEnabled}>
                <View class="pt-2">
                  <Banner message={{ text: t("settings.email.serverOff"), tone: "warning" }} />
                </View>
              </If>
            </View>

            <If when={form() && sends(form()?.provider ?? "inherit")}>
              <View>
                <SectionTitle>{t("settings.email.sender")}</SectionTitle>
                <Card class="gap-4 p-4">
                  <Field
                    testID="email-from-name"
                    label={t("settings.email.fromName")}
                    value={form()?.fromName ?? ""}
                    onChange={(value) => set("fromName", value)}
                    maxLength={100}
                  />
                  <Field
                    testID="email-from-email"
                    label={t("settings.email.fromEmail")}
                    value={form()?.fromEmail ?? ""}
                    onChange={(value) => set("fromEmail", value)}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    maxLength={254}
                  />
                  <If when={form()?.provider === "smtp"}>
                    <View class="gap-4">
                      <Field
                        testID="email-host"
                        label={t("settings.email.host")}
                        value={form()?.host ?? ""}
                        onChange={(value) => set("host", value)}
                        keyboardType="url"
                        autoCapitalize="none"
                        maxLength={253}
                      />
                      <Field
                        testID="email-port"
                        label={t("settings.email.port")}
                        value={form()?.port ?? ""}
                        onChange={(value) => set("port", value)}
                        keyboardType="number-pad"
                        maxLength={5}
                      />
                      <View class="gap-2">
                        <Text class="text-sm font-medium text-foreground">
                          {t("settings.email.encryption")}
                        </Text>
                        <Segmented<"tls" | "starttls">
                          options={[
                            { value: "starttls", label: "STARTTLS" },
                            { value: "tls", label: "TLS" },
                          ]}
                          value={form()?.encryption ?? "starttls"}
                          onChange={(value) => set("encryption", value)}
                        />
                      </View>
                      <Field
                        testID="email-username"
                        label={t("settings.email.username")}
                        value={form()?.username ?? ""}
                        onChange={(value) => set("username", value)}
                        autoCapitalize="none"
                        maxLength={254}
                      />
                    </View>
                  </If>
                  <Field
                    testID="email-secret"
                    label={t(`settings.email.secret.${form()?.provider ?? "smtp"}`)}
                    value={form()?.secret ?? ""}
                    onChange={(value) => set("secret", value)}
                    hint={needsSecret() ? undefined : t("settings.email.secretKept")}
                    masked
                    autoCapitalize="none"
                    maxLength={1024}
                  />
                </Card>
              </View>
            </If>

            <SaveBar
              testID="email"
              dirty={dirty()}
              busy={busy() === "save"}
              message={message()}
              onSave={() => void save()}
              onDiscard={() => {
                edits.set({});
                invalid.set(false);
                message.set(null);
              }}
            />
            <If when={canTest()}>
              <ActionButton
                testID="email-test"
                tone="secondary"
                label={t("settings.email.test")}
                busy={busy() === "test"}
                disabled={busy() !== null}
                onPress={() => void test()}
              />
            </If>
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}
