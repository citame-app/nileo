/**
 * One service, new or as it is: its name, category, time, price, whether clients book it online and
 * who does it. A variant hangs from a service (a length, a size); an extra is added to the services
 * it allows. Saving an existing one sends the version it showed: someone else's change meanwhile
 * reloads it and says so. Archiving hides it from new bookings; restoring brings it back.
 */
import type {
  AdminService,
  AdminStaff,
  CreateServiceRequest,
  ServicePriceType,
  TaxExemption,
  UpdateServiceRequest,
} from "@sob/contracts";
import { computed, resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { permissions } from "../../data/workspace";
import { useNav } from "../../nav";
import {
  type ProcessingDraft,
  processingDraftOf,
  processingOf,
  sameProcessing,
} from "../../processing";
import {
  editorRates,
  exemptionLabel,
  exemptionToSend,
  isZeroRate,
  TAX_EXEMPTIONS,
  taxName,
} from "../../tax";
import {
  ActionButton,
  Card,
  EmptyState,
  ErrorState,
  Loading,
  SectionTitle,
  Segmented,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  Chip,
  catalogChanged,
  centsToInput,
  confirm,
  Field,
  FormFailure,
  isConflict,
  Notice,
  Page,
  parseMinutes,
  parsePrice,
  saveFailure,
  TextField,
} from "./shared";

type Kind = "service" | "variant" | "addon";

interface Draft {
  kind: Kind;
  name: string;
  category: string;
  description: string;
  duration: string;
  buffer: string;
  /** The hands-off middle of the treatment; off keeps the professional busy throughout. */
  processing: ProcessingDraft;
  priceType: ServicePriceType;
  price: string;
  onlineBooking: boolean;
  homeVisit: boolean;
  /** VAT in basis points; null follows the salon default. */
  tax: number | null;
  /** Exemption cause of a 0 % rate; null reports it as not subject (N1). */
  exemption: TaxExemption | null;
  staffIds: string[];
  parentId: string;
  optionLabel: string;
  allowedIds: string[];
}

const PRICE_TYPES: readonly ServicePriceType[] = ["fixed", "from", "variable", "free", "hidden"];

function priceTypeLabel(type: ServicePriceType): string {
  switch (type) {
    case "from":
      return t("catalog.service.priceFrom");
    case "variable":
      return t("catalog.service.priceVariable");
    case "free":
      return t("catalog.service.priceFree");
    case "hidden":
      return t("catalog.service.priceHidden");
    default:
      return t("catalog.service.priceFixed");
  }
}

/** A VAT rate in basis points as the reader writes a percentage. */
const rateLabel = (basisPoints: number) =>
  t("catalog.service.taxRate", { rate: String(basisPoints / 100) });

const unpriced = (type: ServicePriceType) => type === "variable" || type === "free";

/** The version the API checks a configuration against. */
export const serviceVersion = (service: AdminService) =>
  service.version ?? service.catalog?.version ?? 1;

function draftOf(service: AdminService): Draft {
  return {
    kind: service.catalog?.kind ?? "service",
    name: service.name,
    category: service.category ?? "",
    description: service.description ?? "",
    duration: String(service.durationMinutes),
    buffer: String(service.bufferMinutes),
    processing: processingDraftOf(service.processing),
    priceType: service.priceType ?? "fixed",
    price: unpriced(service.priceType ?? "fixed") ? "" : centsToInput(service.priceCents),
    onlineBooking: service.onlineBooking ?? true,
    homeVisit: service.homeVisit ?? false,
    tax: service.taxBasisPoints ?? null,
    exemption: service.taxExemption ?? null,
    staffIds: [...service.staffIds],
    parentId: service.catalog?.kind === "variant" ? service.catalog.parentServiceId : "",
    optionLabel: service.catalog?.kind === "variant" ? service.catalog.optionLabel : "",
    allowedIds: service.catalog?.kind === "addon" ? [...service.catalog.allowedServiceIds] : [],
  };
}

function newDraft(parent: AdminService | undefined, kind: Kind | undefined): Draft {
  const base: Draft = {
    kind: "service",
    name: "",
    category: "",
    description: "",
    duration: "30",
    buffer: "0",
    processing: processingDraftOf(null),
    priceType: "fixed",
    price: "",
    onlineBooking: true,
    homeVisit: false,
    tax: null,
    exemption: null,
    staffIds: [],
    parentId: "",
    optionLabel: "",
    allowedIds: [],
  };
  if (!parent || !kind || kind === "service") return base;
  if (kind === "variant")
    return {
      ...draftOf(parent),
      kind,
      name: `${parent.name} · `,
      description: "",
      parentId: parent.id,
      optionLabel: "",
      allowedIds: [],
    };
  return {
    ...base,
    kind,
    category: parent.category ?? "",
    duration: "0",
    processing: processingDraftOf(null),
    staffIds: [...parent.staffIds],
    allowedIds: [parent.id],
  };
}

/** What is wrong with the draft, as the form says it; null when it can be saved. */
export function validateService(draft: Draft): string | null {
  if (!draft.name.trim()) return t("catalog.service.nameRequired");
  const duration = parseMinutes(draft.duration);
  if (duration === null || (duration === 0 && draft.kind !== "addon"))
    return t("catalog.service.durationInvalid");
  if (parseMinutes(draft.buffer || "0") === null) return t("catalog.service.bufferInvalid");
  if (draft.kind !== "addon" && processingOf(draft.processing, duration) === undefined)
    return t("catalog.service.processingInvalid");
  if (!unpriced(draft.priceType) && parsePrice(draft.price) === null)
    return t("catalog.service.priceInvalid");
  if (draft.kind === "variant" && !draft.parentId) return t("catalog.service.parentRequired");
  if (draft.kind === "variant" && !draft.optionLabel.trim())
    return t("catalog.service.optionRequired");
  if (draft.kind === "addon" && draft.allowedIds.length === 0)
    return t("catalog.service.allowedRequired");
  return null;
}

/**
 * The processing interval to send, only when it differs from `saved`: the duration and the
 * interval then travel in the same versioned write, and an untouched interval is left alone.
 */
export function processingChange(
  draft: Pick<Draft, "kind" | "duration" | "processing">,
  saved: Pick<AdminService, "processing"> | undefined,
): { processing?: { startsAfterMinutes: number; minutes: number } | null } {
  const next =
    draft.kind === "addon"
      ? null
      : (processingOf(draft.processing, parseMinutes(draft.duration)) ?? null);
  if (saved ? sameProcessing(next, saved.processing) : next === null) return {};
  return { processing: next };
}

/** When the treatment needs the professional, as the web editor's example explains it. */
export function processingExplained(draft: Pick<Draft, "duration" | "processing">): string {
  const duration = parseMinutes(draft.duration);
  const processing = processingOf(draft.processing, duration);
  if (!processing || duration === null) return t("catalog.service.processingInvalid");
  return t("catalog.service.processingNeeds", {
    firstEnd: processing.startsAfterMinutes,
    secondStart: processing.startsAfterMinutes + processing.minutes,
    end: duration,
    minutes: processing.minutes,
  });
}

/** The service's fields as the API takes them; `defaultTax` decides whether a cause applies. */
function fields(draft: Draft, currency: string, defaultTax: number | null) {
  return {
    name: draft.name.trim(),
    category: draft.category.trim() || null,
    description: draft.description.trim() || null,
    durationMinutes: parseMinutes(draft.duration) ?? 0,
    bufferMinutes: parseMinutes(draft.buffer || "0") ?? 0,
    priceType: draft.priceType,
    priceCents: unpriced(draft.priceType) ? 0 : (parsePrice(draft.price) ?? 0),
    currency,
    onlineBooking: draft.onlineBooking,
    homeVisit: draft.homeVisit,
    taxBasisPoints: draft.tax,
    taxExemption: exemptionToSend(draft.tax, defaultTax, draft.exemption),
  } satisfies UpdateServiceRequest;
}

export function ServiceEditor(props: {
  id?: string;
  parentId?: string;
  option?: "variant" | "addon";
}) {
  const nav = useNav();
  const canEdit = () => permissions()?.editCatalog === true;
  const draft = signal<Draft | null>(null);
  const busy = signal<"save" | "archive" | null>(null);
  const failure = signal<string | null>(null);
  const reloaded = signal(false);
  // The draft starts from what loads first, and again after a conflict.
  let resetOnLoad = true;

  const data = resource(
    () => (canEdit() ? 1 : null),
    async () => {
      const client = requireApi();
      const [services, staff, settings] = await Promise.all([
        client.admin.services.list(),
        client.admin.staff.list(),
        // Only to name the default VAT; the editor works without it.
        client.admin.settings.get().catch(() => null),
      ]);
      const loaded = {
        services: services.services,
        staff: staff.staff,
        defaultTax: settings?.defaultServiceTaxBasisPoints ?? null,
        // IGIC in the Canary Islands, IPSI in Ceuta and Melilla.
        taxRegime: settings?.taxRegime ?? "iva",
      };
      if (resetOnLoad) {
        resetOnLoad = false;
        const current = props.id ? loaded.services.find((s) => s.id === props.id) : undefined;
        const parent = props.parentId
          ? loaded.services.find((s) => s.id === props.parentId)
          : undefined;
        draft.set(current ? draftOf(current) : props.id ? null : newDraft(parent, props.option));
      }
      return loaded;
    },
  );

  const service = computed(() =>
    props.id ? data()?.services.find((s) => s.id === props.id) : undefined,
  );
  const missing = () => props.id !== undefined && data() !== undefined && !service();
  const currency = () => service()?.currency ?? data()?.services[0]?.currency ?? "EUR";
  const staff = computed(() =>
    (data()?.staff ?? []).filter((m) => m.active || draft()?.staffIds.includes(m.id)),
  );
  const categories = computed(() =>
    [
      ...new Set((data()?.services ?? []).map((s) => s.category).filter(Boolean) as string[]),
    ].sort(),
  );
  /** Services a variant can hang from, or an extra can go with: plain, active services. */
  const mainServices = computed(() =>
    (data()?.services ?? []).filter(
      (s) => !s.catalog && s.id !== props.id && (s.active || draft()?.allowedIds.includes(s.id)),
    ),
  );
  const variants = computed(() =>
    (data()?.services ?? []).filter(
      (s) =>
        props.id &&
        ((s.catalog?.kind === "variant" && s.catalog.parentServiceId === props.id) ||
          (s.catalog?.kind === "addon" && s.catalog.allowedServiceIds.includes(props.id))),
    ),
  );

  const patch = (changes: Partial<Draft>) => {
    const current = draft();
    if (current) draft.set({ ...current, ...changes });
  };
  const toggle = (list: string[], id: string) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  async function save() {
    const current = draft();
    if (!current || busy()) return;
    const invalid = validateService(current);
    if (invalid) {
      failure.set(invalid);
      Haptics.notification("error");
      return;
    }
    busy.set("save");
    failure.set(null);
    reloaded.set(false);
    try {
      const client = requireApi();
      const existing = service();
      const values = {
        ...fields(current, currency(), data()?.defaultTax ?? null),
        ...processingChange(current, existing),
      };
      if (!existing) {
        const request: CreateServiceRequest = {
          ...values,
          staffIds: current.staffIds,
          ...(current.kind === "variant"
            ? {
                catalog: {
                  kind: "variant",
                  parentServiceId: current.parentId,
                  optionLabel: current.optionLabel.trim(),
                },
              }
            : current.kind === "addon"
              ? { catalog: { kind: "addon", allowedServiceIds: current.allowedIds } }
              : {}),
        };
        await client.admin.services.create(request);
      } else {
        const version = serviceVersion(existing);
        await client.admin.services.configure(existing.id, {
          version,
          service: values,
          staffIds: current.staffIds,
          ...(current.kind === "variant"
            ? {
                catalog: { kind: "variant", version, optionLabel: current.optionLabel.trim() },
              }
            : current.kind === "addon"
              ? { catalog: { kind: "addon", version, allowedServiceIds: current.allowedIds } }
              : {}),
        });
      }
      Haptics.notification("success");
      catalogChanged();
      nav.pop();
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
      if (isConflict(error)) {
        resetOnLoad = true;
        reloaded.set(true);
        data.refetch();
      }
    } finally {
      busy.set(null);
    }
  }

  async function setActive(active: boolean) {
    const existing = service();
    if (!existing || busy()) return;
    if (
      !active &&
      !(await confirm({
        title: t("catalog.service.archiveTitle", { name: existing.name }),
        description: t("catalog.service.archiveMessage"),
        action: t("catalog.service.archive"),
        destructive: true,
      }))
    )
      return;
    busy.set("archive");
    failure.set(null);
    try {
      const client = requireApi();
      if (active) await client.admin.services.update(existing.id, { active: true });
      else await client.admin.services.deactivate(existing.id);
      Haptics.notification("success");
      catalogChanged();
      nav.pop();
    } catch (error) {
      Haptics.notification("error");
      failure.set(saveFailure(error));
    } finally {
      busy.set(null);
    }
  }

  const title = () =>
    props.id
      ? t("catalog.service.editTitle")
      : props.option === "variant"
        ? t("catalog.service.newVariant")
        : props.option === "addon"
          ? t("catalog.service.newAddon")
          : t("catalog.service.newTitle");

  return (
    <Page testID="catalog-service" title={title()}>
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(data.error() && !data())}
          else={<ErrorState error={data.error()} onRetry={data.refetch} />}
        >
          <If when={!missing()} else={<EmptyState title={t("errors.notFound")} />}>
            <If when={draft()} else={<Loading />}>
              {(d) => (
                <Scroll
                  class="flex-1"
                  contentClass="gap-4 p-4 pb-12"
                  keyboardShouldPersistTaps="handled"
                >
                  <If when={reloaded()}>
                    <Notice tone="warning" text={t("errors.conflict")} />
                  </If>
                  <If when={!props.id && !props.parentId}>
                    <Segmented<Kind>
                      options={[
                        { value: "service", label: t("catalog.service.kindService") },
                        { value: "variant", label: t("catalog.service.kindVariant") },
                        { value: "addon", label: t("catalog.service.kindAddon") },
                      ]}
                      value={d().kind}
                      onChange={(kind) =>
                        patch({ kind, duration: kind === "addon" ? "0" : d().duration })
                      }
                    />
                  </If>

                  <Card class="gap-4 p-4">
                    <TextField
                      testID="service-name"
                      label={t("catalog.service.name")}
                      value={d().name}
                      onChange={(name) => patch({ name })}
                      autoCapitalize="sentences"
                      maxLength={200}
                    />
                    <TextField
                      testID="service-category"
                      label={t("catalog.service.category")}
                      value={d().category}
                      onChange={(category) => patch({ category })}
                      placeholder={t("catalog.service.categoryPlaceholder")}
                      maxLength={100}
                    />
                    <If when={categories().length > 0}>
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={categories()}>
                          {(name) => (
                            <Chip
                              label={name()}
                              selected={d().category.trim() === name()}
                              onPress={() =>
                                patch({ category: d().category.trim() === name() ? "" : name() })
                              }
                            />
                          )}
                        </Each>
                      </View>
                    </If>
                    <TextField
                      testID="service-description"
                      label={t("catalog.service.description")}
                      value={d().description}
                      onChange={(description) => patch({ description })}
                      placeholder={t("catalog.optional")}
                      multiline
                      maxLength={2000}
                    />
                  </Card>

                  <If when={d().kind === "variant"}>
                    <SectionTitle>{t("catalog.service.variantSection")}</SectionTitle>
                    <Card class="gap-4 p-4">
                      <Field
                        label={t("catalog.service.parent")}
                        hint={props.id ? t("catalog.service.parentFixed") : undefined}
                      >
                        <View class="flex-row flex-wrap gap-2">
                          <Each of={mainServices()}>
                            {(s) => (
                              <Chip
                                testID={`service-parent-${s().id}`}
                                label={s().name}
                                selected={d().parentId === s().id}
                                disabled={props.id !== undefined || props.parentId !== undefined}
                                onPress={() => patch({ parentId: s().id })}
                              />
                            )}
                          </Each>
                        </View>
                      </Field>
                      <TextField
                        testID="service-option"
                        label={t("catalog.service.option")}
                        value={d().optionLabel}
                        onChange={(optionLabel) => patch({ optionLabel })}
                        placeholder={t("catalog.service.optionPlaceholder")}
                        maxLength={80}
                      />
                    </Card>
                  </If>

                  <If when={d().kind === "addon"}>
                    <SectionTitle>{t("catalog.service.addonSection")}</SectionTitle>
                    <Card class="gap-3 p-4">
                      <Text class="text-sm text-muted-foreground">
                        {t("catalog.service.allowedHint")}
                      </Text>
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={mainServices()}>
                          {(s) => (
                            <Chip
                              testID={`service-allowed-${s().id}`}
                              label={s().name}
                              selected={d().allowedIds.includes(s().id)}
                              onPress={() => patch({ allowedIds: toggle(d().allowedIds, s().id) })}
                            />
                          )}
                        </Each>
                      </View>
                    </Card>
                  </If>

                  <SectionTitle>{t("catalog.service.timeSection")}</SectionTitle>
                  <Card class="gap-4 p-4">
                    <View class="flex-row gap-3">
                      <View class="flex-1">
                        <TextField
                          testID="service-duration"
                          label={t("catalog.service.duration")}
                          value={d().duration}
                          onChange={(duration) => patch({ duration })}
                          keyboardType="number-pad"
                          maxLength={4}
                        />
                      </View>
                      <View class="flex-1">
                        <TextField
                          testID="service-buffer"
                          label={t("catalog.service.buffer")}
                          value={d().buffer}
                          onChange={(buffer) => patch({ buffer })}
                          keyboardType="number-pad"
                          maxLength={4}
                        />
                      </View>
                    </View>
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={[15, 30, 45, 60, 90, 120]}>
                        {(minutes) => (
                          <Chip
                            label={`${minutes()}′`}
                            selected={d().duration === String(minutes())}
                            onPress={() => patch({ duration: String(minutes()) })}
                          />
                        )}
                      </Each>
                    </View>
                    <Text class="text-xs text-muted-foreground">
                      {t("catalog.service.bufferHint")}
                    </Text>
                  </Card>

                  <If when={d().kind !== "addon"}>
                    <SectionTitle>{t("catalog.service.processingSection")}</SectionTitle>
                    <Card>
                      <Toggle
                        testID="service-processing"
                        label={t("catalog.service.processingToggle")}
                        hint={t("catalog.service.processingHint")}
                        checked={d().processing.enabled}
                        onChange={(enabled) =>
                          patch({ processing: { ...d().processing, enabled } })
                        }
                      />
                      <If when={d().processing.enabled}>
                        <View class="gap-3 p-4 pt-0">
                          <View class="flex-row gap-3">
                            <View class="flex-1">
                              <TextField
                                testID="service-processing-before"
                                label={t("catalog.service.processingBefore")}
                                value={d().processing.before}
                                onChange={(before) =>
                                  patch({ processing: { ...d().processing, before } })
                                }
                                keyboardType="number-pad"
                                maxLength={4}
                              />
                            </View>
                            <View class="flex-1">
                              <TextField
                                testID="service-processing-minutes"
                                label={t("catalog.service.processingMinutes")}
                                value={d().processing.minutes}
                                onChange={(minutes) =>
                                  patch({ processing: { ...d().processing, minutes } })
                                }
                                keyboardType="number-pad"
                                maxLength={4}
                              />
                            </View>
                          </View>
                          <Text
                            testID="service-processing-explained"
                            class="text-xs text-muted-foreground"
                          >
                            {processingExplained(d())}
                          </Text>
                        </View>
                      </If>
                    </Card>
                  </If>

                  <SectionTitle>{t("catalog.service.priceSection")}</SectionTitle>
                  <Card class="gap-4 p-4">
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={PRICE_TYPES}>
                        {(type) => (
                          <Chip
                            testID={`service-price-type-${type()}`}
                            label={priceTypeLabel(type())}
                            selected={d().priceType === type()}
                            onPress={() => patch({ priceType: type() })}
                          />
                        )}
                      </Each>
                    </View>
                    <If when={!unpriced(d().priceType)}>
                      <TextField
                        testID="service-price"
                        label={t("catalog.service.price", { currency: currency() })}
                        value={d().price}
                        onChange={(price) => patch({ price })}
                        keyboardType="decimal-pad"
                        placeholder="25,00"
                        maxLength={12}
                      />
                    </If>
                    <Field label={t("catalog.service.tax", { tax: taxName(data()?.taxRegime) })}>
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={editorRates(data()?.taxRegime, d().tax)}>
                          {(rate) => (
                            <Chip
                              testID={`service-tax-${rate()}`}
                              label={rateLabel(rate())}
                              selected={d().tax === rate()}
                              onPress={() => patch({ tax: rate() })}
                            />
                          )}
                        </Each>
                        <Chip
                          testID="service-tax-default"
                          label={
                            data()?.defaultTax == null
                              ? t("catalog.service.taxDefault")
                              : t("catalog.service.taxDefaultRate", {
                                  rate: rateLabel(data()?.defaultTax ?? 0),
                                })
                          }
                          selected={d().tax === null}
                          onPress={() => patch({ tax: null })}
                        />
                      </View>
                    </Field>
                    <If when={isZeroRate(d().tax, data()?.defaultTax ?? null)}>
                      <Field label={t("catalog.service.exemption")}>
                        <View class="flex-row flex-wrap gap-2">
                          <Chip
                            testID="service-exemption-none"
                            label={exemptionLabel(null)}
                            selected={d().exemption === null}
                            onPress={() => patch({ exemption: null })}
                          />
                          <Each of={[...TAX_EXEMPTIONS]}>
                            {(cause) => (
                              <Chip
                                testID={`service-exemption-${cause()}`}
                                label={exemptionLabel(cause())}
                                selected={d().exemption === cause()}
                                onPress={() => patch({ exemption: cause() })}
                              />
                            )}
                          </Each>
                        </View>
                      </Field>
                    </If>
                  </Card>

                  <SectionTitle>{t("catalog.service.bookingSection")}</SectionTitle>
                  <Card>
                    <Toggle
                      testID="service-online"
                      label={t("catalog.service.online")}
                      hint={t("catalog.service.onlineHint")}
                      checked={d().onlineBooking}
                      onChange={(onlineBooking) => patch({ onlineBooking })}
                    />
                    <View class="ml-4 h-px bg-border" />
                    <Toggle
                      testID="service-home"
                      label={t("catalog.service.homeVisit")}
                      checked={d().homeVisit}
                      onChange={(homeVisit) => patch({ homeVisit })}
                    />
                  </Card>

                  <SectionTitle>{t("catalog.service.staffSection")}</SectionTitle>
                  <Card class="gap-3 p-4">
                    <If
                      when={staff().length > 0}
                      else={
                        <Text class="text-sm text-muted-foreground">
                          {t("catalog.service.noStaff")}
                        </Text>
                      }
                    >
                      <View class="flex-row flex-wrap gap-2">
                        <Each of={staff()}>
                          {(member: () => AdminStaff) => (
                            <Chip
                              testID={`service-staff-${member().id}`}
                              label={member().displayName}
                              selected={d().staffIds.includes(member().id)}
                              onPress={() => patch({ staffIds: toggle(d().staffIds, member().id) })}
                            />
                          )}
                        </Each>
                      </View>
                      <If when={d().staffIds.length === 0}>
                        <Text class="text-xs text-warning-fg">
                          {t("catalog.service.nobodyHint")}
                        </Text>
                      </If>
                    </If>
                  </Card>

                  <If when={props.id && d().kind === "service"}>
                    <SectionTitle>{t("catalog.service.optionsSection")}</SectionTitle>
                    <Card class="gap-2 p-4">
                      <Each of={variants()}>
                        {(row) => (
                          <Text class="text-sm text-foreground">
                            {`· ${row().name}${row().active ? "" : ` (${t("catalog.services.archivedOne")})`}`}
                          </Text>
                        )}
                      </Each>
                      <View class="flex-row flex-wrap gap-2 pt-1">
                        <ActionButton
                          testID="service-add-variant"
                          tone="secondary"
                          label={t("catalog.service.addVariant")}
                          onPress={() =>
                            props.id &&
                            nav.push({
                              kind: "catalog.service",
                              parentId: props.id,
                              option: "variant",
                            })
                          }
                        />
                        <ActionButton
                          testID="service-add-addon"
                          tone="secondary"
                          label={t("catalog.service.addAddon")}
                          onPress={() =>
                            props.id &&
                            nav.push({
                              kind: "catalog.service",
                              parentId: props.id,
                              option: "addon",
                            })
                          }
                        />
                      </View>
                    </Card>
                  </If>

                  <FormFailure text={failure()} />
                  <ActionButton
                    testID="service-save"
                    label={props.id ? t("catalog.save") : t("catalog.service.create")}
                    busy={busy() === "save"}
                    disabled={busy() !== null}
                    onPress={() => void save()}
                  />
                  <If when={service()}>
                    {(existing) => (
                      <ActionButton
                        testID={existing().active ? "service-archive" : "service-restore"}
                        tone={existing().active ? "danger" : "secondary"}
                        label={
                          existing().active
                            ? t("catalog.service.archive")
                            : t("catalog.service.restore")
                        }
                        busy={busy() === "archive"}
                        disabled={busy() !== null}
                        onPress={() => void setActive(!existing().active)}
                      />
                    )}
                  </If>
                </Scroll>
              )}
            </If>
          </If>
        </If>
      </If>
    </Page>
  );
}
