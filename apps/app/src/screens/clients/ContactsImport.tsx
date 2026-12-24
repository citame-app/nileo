/**
 * Contacts from the phone into the directory. Native Shell has no address book API, so the phone's
 * contacts come as a vCard file (`.vcf`: Contacts → share or export) picked with the system's file
 * picker. The file is read on the device, turned into the client import's CSV and reviewed by the
 * same API as the web import: new contacts start selected, existing ones and repeats are shown as
 * duplicates and skipped, conflicting ones cannot be imported. Importing never grants marketing
 * consent nor creates an account.
 */
import {
  CLIENT_CSV_MAX_BYTES,
  type ClientImportPreview,
  parseVcards,
  vcardsToCsv,
} from "@sob/contracts";
import { Picker, Scroll, signal, Text, View } from "nsh";
import { Button, NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  failureText,
  PAGE_HEADER,
  PageTitle,
  Pill,
  Row,
  Screen,
  SectionTitle,
  type PillTone,
} from "../../ui/kit";
import { markClientsChanged } from "./changes";

type ImportRow = ClientImportPreview["rows"][number];

/** The rows a fresh review selects: every new contact. */
export function initialSelection(preview: ClientImportPreview): number[] {
  return preview.rows.filter((row) => row.status === "create").map((row) => row.row);
}

function statusPill(row: ImportRow): { label: string; tone: PillTone } {
  switch (row.status) {
    case "create":
      return { label: t("clients.import.new"), tone: "success" };
    case "duplicate":
      return { label: t("clients.import.duplicate"), tone: "neutral" };
    case "ambiguous":
      return { label: t("clients.import.conflict"), tone: "warning" };
    default:
      return { label: t("clients.import.invalid"), tone: "danger" };
  }
}

function rowDetail(row: ImportRow): string {
  const contact = [row.phone, row.email].filter(Boolean).join(" · ");
  if (row.status === "duplicate" && row.matches.length)
    return t("clients.import.exists", { names: row.matches.map((m) => m.name).join(", ") });
  if (row.status === "duplicate" && row.duplicateRow) return t("clients.import.repeated");
  if (row.status === "ambiguous")
    return t("clients.import.conflictDetail", {
      names: row.matches.map((m) => m.name).join(", "),
    });
  if (row.status === "invalid") return t("clients.import.invalidDetail");
  return contact;
}

export function ContactsImport() {
  const nav = useNav();
  const allowed = () => permissions()?.deleteClients === true;
  const csv = signal<string | null>(null);
  const left = signal(0);
  const unreadable = signal(0);
  const preview = signal<ClientImportPreview | null>(null);
  const selected = signal<number[]>([]);
  const busy = signal<"pick" | "import" | null>(null);
  const failure = signal<string | null>(null);
  const done = signal<number | null>(null);
  // One key per reviewed selection: a retry after a lost answer imports once.
  let key = crypto.randomUUID();

  async function pick() {
    if (busy()) return;
    failure.set(null);
    done.set(null);
    busy.set("pick");
    try {
      const [file] = await Picker.pickFiles({
        filters: [{ name: t("clients.import.vcard"), extensions: ["vcf", "vcard"] }],
        maxSize: 4 * CLIENT_CSV_MAX_BYTES,
      });
      if (!file) return;
      if (file.status !== "read" || !file.file) {
        failure.set(t("clients.import.tooLarge"));
        return;
      }
      const { contacts, skipped } = parseVcards(await file.file.text());
      if (!contacts.length) {
        failure.set(t("clients.import.empty"));
        return;
      }
      const converted = vcardsToCsv(contacts);
      if (new TextEncoder().encode(converted.csv).length > CLIENT_CSV_MAX_BYTES) {
        failure.set(t("clients.import.tooLarge"));
        return;
      }
      const reviewed = await requireApi().admin.clients.previewImport(converted.csv);
      csv.set(converted.csv);
      left.set(converted.left);
      unreadable.set(skipped);
      preview.set(reviewed);
      selected.set(initialSelection(reviewed));
      key = crypto.randomUUID();
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
    } finally {
      busy.set(null);
    }
  }

  function toggle(row: ImportRow) {
    if (row.status !== "create" || busy()) return;
    const current = selected();
    selected.set(
      current.includes(row.row) ? current.filter((n) => n !== row.row) : [...current, row.row],
    );
    key = crypto.randomUUID();
  }

  async function save() {
    const reviewed = preview();
    const text = csv();
    if (!reviewed || !text || !selected().length || busy()) return;
    busy.set("import");
    failure.set(null);
    try {
      const result = await requireApi().admin.clients.import({
        csv: text,
        reviewHash: reviewed.reviewHash,
        idempotencyKey: key,
        rows: selected(),
      });
      Haptics.notification("success");
      markClientsChanged();
      done.set(result.created);
      preview.set(null);
      csv.set(null);
      selected.set([]);
    } catch (error) {
      Haptics.notification("error");
      failure.set(failureText(error));
    } finally {
      busy.set(null);
    }
  }

  return (
    <NavPage
      testID="contacts-import"
      headerTitle={<PageTitle>{t("clients.import.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
    >
      <Screen>
        <If
          when={allowed()}
          else={
            <EmptyState title={t("clients.noAccessTitle")} message={t("clients.import.noAccess")} />
          }
        >
          <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
            <Text class="px-1 text-sm text-muted-foreground">{t("clients.import.lead")}</Text>
            <Text class="px-1 text-sm text-muted-foreground">{t("clients.import.consent")}</Text>

            <If when={done() !== null}>
              <View
                testID="contacts-import-done"
                class="gap-3 rounded-(--radius-lg) bg-success-soft p-3"
                accessibilityLiveRegion="polite"
              >
                <Text class="text-sm text-success-fg">
                  {t("clients.import.done", { count: done() ?? 0 })}
                </Text>
                <ActionButton
                  tone="secondary"
                  label={t("clients.import.back")}
                  onPress={() => nav.pop()}
                />
              </View>
            </If>

            <If when={failure()}>
              <View
                class="rounded-(--radius-lg) bg-danger-soft p-3"
                accessibilityLiveRegion="assertive"
              >
                <Text class="text-sm text-danger-fg">{failure()}</Text>
              </View>
            </If>

            <ActionButton
              testID="contacts-import-pick"
              tone={preview() ? "secondary" : "primary"}
              label={preview() ? t("clients.import.pickAnother") : t("clients.import.pick")}
              busy={busy() === "pick"}
              onPress={() => void pick()}
            />

            <If when={preview()}>
              {(reviewed) => (
                <View class="gap-3">
                  <SectionTitle>{t("clients.import.review")}</SectionTitle>
                  <Text testID="contacts-import-counts" class="px-1 text-sm text-foreground">
                    {t("clients.import.counts", {
                      create: reviewed().counts.create,
                      duplicate: reviewed().counts.duplicate,
                      other: reviewed().counts.invalid + reviewed().counts.ambiguous,
                    })}
                  </Text>
                  <If when={left() > 0 || unreadable() > 0}>
                    <Text class="px-1 text-xs text-muted-foreground">
                      {t("clients.import.notRead", { count: left() + unreadable() })}
                    </Text>
                  </If>
                  <Card>
                    <Each of={reviewed().rows}>
                      {(row, index) => {
                        const pill = () => statusPill(row());
                        const chosen = () => selected().includes(row().row);
                        return (
                          <View>
                            <If when={index() > 0}>
                              <Divider />
                            </If>
                            <If
                              when={row().status === "create"}
                              else={
                                <Row
                                  title={row().name || t("clients.import.noName")}
                                  subtitle={rowDetail(row())}
                                  trailing={<Pill label={pill().label} tone={pill().tone} />}
                                />
                              }
                            >
                              <Button
                                testID={`contacts-import-row-${row().row}`}
                                role="checkbox"
                                selected={chosen()}
                                onPress={() => toggle(row())}
                                class="min-h-14 flex-row items-center gap-3 px-4 py-3 active:bg-muted"
                              >
                                <View
                                  class={`h-6 w-6 items-center justify-center rounded-(--radius-sm) border ${
                                    chosen() ? "border-primary bg-primary" : "border-input bg-card"
                                  }`}
                                >
                                  <If when={chosen()}>
                                    <Text class="text-xs font-bold text-primary-foreground">✓</Text>
                                  </If>
                                </View>
                                <View class="flex-1 gap-0.5">
                                  <Text class="text-base text-foreground">{row().name}</Text>
                                  <Text class="text-sm text-muted-foreground">
                                    {rowDetail(row())}
                                  </Text>
                                </View>
                                <Pill label={pill().label} tone={pill().tone} />
                              </Button>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </Card>
                  <ActionButton
                    testID="contacts-import-save"
                    label={t("clients.import.save", { count: selected().length })}
                    busy={busy() === "import"}
                    disabled={selected().length === 0}
                    onPress={() => void save()}
                  />
                </View>
              )}
            </If>
          </Scroll>
        </If>
      </Screen>
    </NavPage>
  );
}
