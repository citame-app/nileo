/**
 * Secret keys that let a switchboard, the salon's website or another centre of the chain use
 * Nileo's API. A new key's secret is shown once, to copy; revoking one stops it at once.
 */
import {
  type ApiKey,
  apiKeyInputSchema,
  INTEGRATION_SCOPES,
  type IntegrationScope,
} from "@sob/contracts";
import { Clipboard, resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { timeZone } from "../../data/workspace";
import { formatDateTime } from "../../format";
import { ActionButton, Card, Divider, failureText, Pill, SectionTitle } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import { Banner, Body, confirm, Field, Loaded, type Message, SettingsPage } from "./parts";

export function ApiKeys() {
  const keys = resource(async () => (await requireApi().admin.apiKeys.list()).keys);
  const name = signal("");
  const scopes = signal<IntegrationScope[]>(["catalog:read", "bookings:write"]);
  const nameError = signal<string | null>(null);
  const creating = signal(false);
  const revoking = signal<string | null>(null);
  const secret = signal<string | null>(null);
  const copied = signal(false);
  const message = signal<Message | null>(null);

  function toggleScope(scope: IntegrationScope, on: boolean) {
    const current = scopes().filter((item) => item !== scope);
    scopes.set(on ? [...current, scope] : current);
    message.set(null);
  }

  async function create() {
    if (creating()) return;
    const input = apiKeyInputSchema.safeParse({
      name: name(),
      scopes: INTEGRATION_SCOPES.filter((scope) => scopes().includes(scope)),
    });
    if (!input.success) {
      nameError.set(name().trim() ? null : t("settings.apiKeys.nameRequired"));
      message.set({
        text: scopes().length ? t("settings.checkFields") : t("settings.apiKeys.scopeRequired"),
        tone: "danger",
      });
      Haptics.notification("error");
      return;
    }
    creating.set(true);
    message.set(null);
    try {
      const created = await requireApi().admin.apiKeys.create(input.data);
      secret.set(created.secret);
      copied.set(false);
      name.set("");
      keys.refetch();
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      creating.set(false);
    }
  }

  async function copy() {
    const value = secret();
    if (!value) return;
    const result = await Clipboard.writeText(value);
    copied.set(result !== "failed");
    if (result !== "failed") Haptics.notification("success");
  }

  async function revoke(key: ApiKey) {
    if (revoking()) return;
    const ok = await confirm(
      t("settings.apiKeys.revokeTitle", { name: key.name }),
      t("settings.apiKeys.revokeMessage"),
      t("settings.apiKeys.revoke"),
    );
    if (!ok) return;
    revoking.set(key.id);
    message.set(null);
    try {
      await requireApi().admin.apiKeys.revoke(key.id);
      message.set({ text: t("settings.apiKeys.revoked", { name: key.name }), tone: "success" });
      Haptics.notification("success");
      keys.refetch();
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      keys.refetch();
    } finally {
      revoking.set(null);
    }
  }

  const used = (key: ApiKey) =>
    key.lastUsedAt
      ? t("settings.apiKeys.lastUsed", {
          date: formatDateTime(key.lastUsedAt, displayLocale(), timeZone()),
        })
      : t("settings.apiKeys.neverUsed");

  return (
    <SettingsPage testID="settings-api-keys" title={t("settings.apiKeys.title")}>
      <Body refreshing={keys.loading() && keys() !== undefined} onRefresh={keys.refetch}>
        <Text class="px-1 text-sm text-muted-foreground">{t("settings.apiKeys.lead")}</Text>

        <If
          when={secret()}
          else={
            <View>
              <SectionTitle>{t("settings.apiKeys.new")}</SectionTitle>
              <Card class="gap-4 p-4">
                <Field
                  testID="api-key-name"
                  label={t("settings.apiKeys.name")}
                  hint={t("settings.apiKeys.nameHint")}
                  value={name()}
                  onChange={(value) => {
                    name.set(value);
                    nameError.set(null);
                    message.set(null);
                  }}
                  error={nameError()}
                  maxLength={80}
                />
              </Card>
              <Text class="px-1 pb-2 pt-4 text-sm font-medium text-foreground">
                {t("settings.apiKeys.scopes")}
              </Text>
              <Card>
                <Each of={INTEGRATION_SCOPES}>
                  {(scope, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Toggle
                        testID={`api-key-scope-${scope()}`}
                        label={t(`settings.apiKeys.scope.${scope()}`)}
                        checked={scopes().includes(scope())}
                        onChange={(on) => toggleScope(scope(), on)}
                      />
                    </View>
                  )}
                </Each>
              </Card>
              <View class="gap-3 pt-4">
                <If when={message()}>
                  {(m) => <Banner message={m()} testID="api-keys-message" />}
                </If>
                <ActionButton
                  testID="api-key-create"
                  label={t("settings.apiKeys.create")}
                  busy={creating()}
                  onPress={() => void create()}
                />
              </View>
            </View>
          }
        >
          {(value) => (
            <Card class="gap-3 p-4">
              <Text class="text-lg font-semibold text-foreground">
                {t("settings.apiKeys.secretTitle")}
              </Text>
              <Text class="text-sm text-muted-foreground">{t("settings.apiKeys.secretHelp")}</Text>
              <Field
                testID="api-key-secret"
                label={t("settings.apiKeys.secret")}
                value={value()}
                onChange={() => undefined}
                readonly
              />
              <ActionButton
                testID="api-key-copy"
                tone="secondary"
                label={copied() ? t("settings.apiKeys.copied") : t("settings.apiKeys.copy")}
                onPress={() => void copy()}
              />
              <ActionButton
                testID="api-key-done"
                label={t("settings.apiKeys.done")}
                onPress={() => {
                  secret.set(null);
                  copied.set(false);
                }}
              />
            </Card>
          )}
        </If>

        <View>
          <SectionTitle>{t("settings.apiKeys.keys")}</SectionTitle>
          <If when={secret() && message()}>
            <View class="pb-3">
              <Banner message={message() as Message} />
            </View>
          </If>
          <Loaded value={keys()} error={keys.error()} onRetry={keys.refetch}>
            {(list) => (
              <If
                when={list().length > 0}
                else={
                  <Text class="px-1 text-sm text-muted-foreground">
                    {t("settings.apiKeys.empty")}
                  </Text>
                }
              >
                <Card>
                  <Each of={list()}>
                    {(key, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <View testID={`api-key-${key().id}`} class="gap-2 px-4 py-3">
                          <View class="flex-row items-center justify-between gap-3">
                            <Text class="shrink text-base font-medium text-foreground">
                              {key().name}
                            </Text>
                            <If when={key().revokedAt}>
                              <Pill label={t("settings.apiKeys.revokedPill")} tone="neutral" />
                            </If>
                          </View>
                          <Text class="text-sm text-muted-foreground">
                            {`${key().prefix}… · ${used(key())}`}
                          </Text>
                          <Text class="text-sm text-muted-foreground">
                            {key()
                              .scopes.map((scope) => t(`settings.apiKeys.scopeShort.${scope}`))
                              .join(" · ")}
                          </Text>
                          <If when={!key().revokedAt}>
                            <ActionButton
                              testID={`api-key-revoke-${key().id}`}
                              tone="danger"
                              label={t("settings.apiKeys.revoke")}
                              busy={revoking() === key().id}
                              disabled={revoking() !== null}
                              onPress={() => void revoke(key())}
                            />
                          </If>
                        </View>
                      </View>
                    )}
                  </Each>
                </Card>
              </If>
            )}
          </Loaded>
        </View>
      </Body>
    </SettingsPage>
  );
}
