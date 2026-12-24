/**
 * Home visits: the zones the salon travels to, matched by postcode, with the travel fee added to
 * the receipt and the travel time that blocks the professional's agenda around the visit. Every
 * member of staff reads them (to quote on the phone); the owner adds, edits and removes them.
 */
import {
  HOME_VISIT_TRAVEL_MAX_MINUTES,
  type HomeVisitZones,
  upsertHomeVisitZoneSchema,
  type HomeVisitZone as Zone,
} from "@sob/contracts";
import { resource, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { formatMoney } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  failureText,
  Pill,
  Row,
  SectionTitle,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  Banner,
  Body,
  confirm,
  Field,
  hundredthsText,
  Loaded,
  type Message,
  parseHundredths,
  parseWhole,
  SaveBar,
  SettingsPage,
} from "./parts";

/** Bumped after a zone is saved or removed, so the list shows it on the way back. */
const revision = signal(0);

const loadZones = () => requireApi().homeVisits.zones();

const money = (cents: number) => formatMoney(cents, "EUR", displayLocale());

function summary(zone: Zone): string {
  const codes =
    zone.postcodes.length > 4
      ? `${zone.postcodes.slice(0, 4).join(", ")}…`
      : zone.postcodes.join(", ");
  return t("settings.homeVisits.summary", {
    fee: money(zone.feeCents),
    minutes: zone.travelMinutes,
    codes,
  });
}

export function HomeVisits() {
  const nav = useNav();
  const zones = resource(
    () => revision() + 1,
    () => loadZones(),
  );

  return (
    <SettingsPage testID="settings-home-visits" title={t("settings.homeVisits.title")}>
      <Loaded value={zones()} error={zones.error()} onRetry={zones.refetch}>
        {(data) => (
          <Body refreshing={zones.loading()} onRefresh={zones.refetch}>
            <Text class="px-1 text-sm text-muted-foreground">{t("settings.homeVisits.lead")}</Text>
            <If when={!data().canManage}>
              <Banner message={{ text: t("settings.homeVisits.readOnly"), tone: "info" }} />
            </If>
            <If
              when={data().zones.length > 0}
              else={<EmptyState title={t("settings.homeVisits.empty")} />}
            >
              <Card>
                <Each of={data().zones}>
                  {(zone, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <Row
                        testID={`home-visit-zone-${zone().id}`}
                        title={zone().name}
                        subtitle={summary(zone())}
                        trailing={
                          zone().active ? undefined : (
                            <Pill label={t("settings.homeVisits.paused")} tone="warning" />
                          )
                        }
                        onPress={
                          data().canManage
                            ? () => nav.push({ kind: "settings.homeVisitZone", id: zone().id })
                            : undefined
                        }
                      />
                    </View>
                  )}
                </Each>
              </Card>
            </If>
            <If when={data().canManage}>
              <ActionButton
                testID="home-visit-add"
                label={t("settings.homeVisits.add")}
                onPress={() => nav.push({ kind: "settings.homeVisitZone" })}
              />
            </If>
          </Body>
        )}
      </Loaded>
    </SettingsPage>
  );
}

interface Form {
  name: string;
  postcodes: string;
  fee: string;
  travel: string;
  active: boolean;
}

const toForm = (zone: Zone | undefined): Form => ({
  name: zone?.name ?? "",
  postcodes: zone?.postcodes.join(", ") ?? "",
  fee: zone ? hundredthsText(zone.feeCents) : "",
  travel: zone ? String(zone.travelMinutes) : "30",
  active: zone?.active ?? true,
});

type Errors = Partial<Record<keyof Form, string>>;

/** One zone's editor; without `id`, a new zone. */
export function HomeVisitZone(props: { id?: string }) {
  const nav = useNav();
  const zones = resource(() => loadZones());
  const edits = signal<Partial<Form>>({});
  const errors = signal<Errors>({});
  const busy = signal<"save" | "remove" | null>(null);
  const message = signal<Message | null>(null);

  const zone = () => (props.id ? zones()?.zones.find((z) => z.id === props.id) : undefined);
  const missing = () => !!props.id && !!zones() && !zone();
  const form = (): Form => ({ ...toForm(zone()), ...edits() });
  const dirty = () => JSON.stringify(form()) !== JSON.stringify(toForm(zone()));

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    edits.set({ ...edits(), [key]: value });
    errors.set({});
    message.set(null);
  }

  function done(data: HomeVisitZones, text: string) {
    zones.mutate(data);
    edits.set({});
    revision.set(revision() + 1);
    Haptics.notification("success");
    message.set({ text, tone: "success" });
    nav.pop();
  }

  async function save() {
    if (busy()) return;
    const current = form();
    const found: Errors = {};
    const codes = current.postcodes
      .split(/[\s,;]+/)
      .map((code) => code.trim())
      .filter(Boolean);
    if (!current.name.trim()) found.name = t("settings.homeVisits.nameRequired");
    if (!codes.length || codes.some((code) => !/^\d{2,5}$/.test(code)))
      found.postcodes = t("settings.homeVisits.postcodesInvalid");
    const fee = parseHundredths(current.fee || "0");
    if (fee === null || fee > 100_000) found.fee = t("settings.homeVisits.feeInvalid");
    const travel = parseWhole(current.travel);
    if (travel === null || travel > HOME_VISIT_TRAVEL_MAX_MINUTES)
      found.travel = t("settings.homeVisits.travelInvalid", {
        max: HOME_VISIT_TRAVEL_MAX_MINUTES,
      });
    const parsed = upsertHomeVisitZoneSchema.safeParse({
      name: current.name.trim(),
      postcodes: codes,
      feeCents: fee ?? 0,
      travelMinutes: travel ?? 0,
      active: current.active,
      ...(zone() ? { sortOrder: zone()?.sortOrder } : {}),
    });
    if (Object.keys(found).length || !parsed.success) {
      errors.set(found);
      message.set({ text: t("settings.checkFields"), tone: "danger" });
      Haptics.notification("error");
      return;
    }
    busy.set("save");
    message.set(null);
    try {
      const id = props.id;
      const data = id
        ? await requireApi().homeVisits.updateZone(id, parsed.data)
        : await requireApi().homeVisits.createZone(parsed.data);
      done(data, t("settings.homeVisits.saved"));
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
      if (failureKind(error) === "not_found") zones.refetch();
    } finally {
      busy.set(null);
    }
  }

  async function remove() {
    const id = props.id;
    const current = zone();
    if (!id || !current || busy()) return;
    const ok = await confirm(
      t("settings.homeVisits.removeTitle", { name: current.name }),
      t("settings.homeVisits.removeMessage"),
      t("settings.homeVisits.remove"),
    );
    if (!ok) return;
    busy.set("remove");
    message.set(null);
    try {
      done(await requireApi().homeVisits.deleteZone(id), t("settings.homeVisits.removed"));
    } catch (error) {
      Haptics.notification("error");
      message.set({ text: failureText(error), tone: "danger" });
    } finally {
      busy.set(null);
    }
  }

  return (
    <SettingsPage
      testID="settings-home-visit-zone"
      title={props.id ? t("settings.homeVisits.editZone") : t("settings.homeVisits.newZone")}
      dirty={dirty() && busy() === null}
    >
      <Loaded value={zones()} error={zones.error()} onRetry={zones.refetch}>
        {() => (
          <If when={!missing()} else={<EmptyState title={t("settings.homeVisits.gone")} />}>
            <Body>
              <Card class="gap-4 p-4">
                <Field
                  testID="zone-name"
                  label={t("settings.homeVisits.name")}
                  value={form().name}
                  onChange={(value) => set("name", value)}
                  error={errors().name}
                  maxLength={80}
                />
                <Field
                  testID="zone-postcodes"
                  label={t("settings.homeVisits.postcodes")}
                  hint={t("settings.homeVisits.postcodesHint")}
                  value={form().postcodes}
                  onChange={(value) => set("postcodes", value)}
                  error={errors().postcodes}
                  keyboardType="numbers-and-punctuation"
                  multiline
                  maxLength={1200}
                />
                <Field
                  testID="zone-fee"
                  label={t("settings.homeVisits.fee")}
                  value={form().fee}
                  onChange={(value) => set("fee", value)}
                  error={errors().fee}
                  placeholder="0"
                  keyboardType="decimal-pad"
                  maxLength={8}
                />
                <Field
                  testID="zone-travel"
                  label={t("settings.homeVisits.travel")}
                  value={form().travel}
                  onChange={(value) => set("travel", value)}
                  error={errors().travel}
                  keyboardType="number-pad"
                  maxLength={3}
                />
              </Card>
              <Card>
                <Toggle
                  testID="zone-active"
                  label={t("settings.homeVisits.active")}
                  hint={t("settings.homeVisits.activeHint")}
                  checked={form().active}
                  onChange={(checked) => set("active", checked)}
                />
              </Card>
              <SaveBar
                testID="zone"
                dirty={dirty() || !props.id}
                busy={busy() === "save"}
                message={message()}
                onSave={() => void save()}
                onDiscard={() => {
                  edits.set({});
                  errors.set({});
                  message.set(null);
                }}
              />
              <If when={props.id}>
                <SectionTitle>{t("settings.homeVisits.danger")}</SectionTitle>
                <ActionButton
                  testID="zone-remove"
                  tone="danger"
                  label={t("settings.homeVisits.remove")}
                  busy={busy() === "remove"}
                  disabled={busy() !== null}
                  onPress={() => void remove()}
                />
              </If>
            </Body>
          </If>
        )}
      </Loaded>
    </SettingsPage>
  );
}
