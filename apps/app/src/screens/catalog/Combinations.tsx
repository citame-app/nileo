/**
 * Combinations: several services booked together, in order (a cut and then a colour). A
 * combination may have a closed price, a price for each of its services, done by the professionals
 * chosen for it, and be bookable online or only by the team.
 */
import type { AdminService, AdminStaff, ServiceCombination } from "@sob/contracts";
import { computed, List, resource, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions } from "../../data/workspace";
import { formatMoney } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  EmptyState,
  ErrorState,
  Loading,
  Pill,
  SectionTitle,
  HeaderActions,
} from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";
import {
  AddButton,
  Chip,
  catalogChanged,
  catalogRevision,
  centsToInput,
  FormFailure,
  isConflict,
  Notice,
  newKey,
  Page,
  parsePrice,
  saveFailure,
  TextField,
} from "./shared";

async function loadAll() {
  const client = requireApi();
  const [combinations, services, staff] = await Promise.all([
    client.combinations.admin(),
    client.admin.services.list(),
    client.admin.staff.list(),
  ]);
  return {
    combinations: combinations.combinations,
    services: services.services,
    staff: staff.staff,
  };
}

export function Combinations() {
  const nav = useNav();
  const canEdit = () => permissions()?.editCatalog === true;
  const data = resource(() => (canEdit() ? catalogRevision() + 1 : null), loadAll);
  const names = computed(() => new Map((data()?.services ?? []).map((s) => [s.id, s.name])));
  const sorted = computed(() =>
    [...(data()?.combinations ?? [])].sort(
      (a, b) =>
        Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, displayLocale()),
    ),
  );

  return (
    <Page
      testID="catalog-combinations"
      title={t("catalog.combinations.title")}
      right={
        <HeaderActions when={canEdit()}>
          <AddButton
            testID="combination-add"
            label={t("catalog.combinations.add")}
            onPress={() => nav.push({ kind: "catalog.combination" })}
          />
        </HeaderActions>
      }
    >
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(data.error() && !data())}
          else={<ErrorState error={data.error()} onRetry={data.refetch} />}
        >
          <If when={data()} else={<Loading />}>
            <List
              testID="combinations-list"
              each={sorted()}
              keyExtractor={(combination) => combination.id}
              estimatedItemSize={72}
              refreshing={data.loading() && data() !== undefined}
              onRefresh={data.refetch}
              style={{ flex: 1 }}
              contentClass="px-4 pb-8 pt-2"
              empty={() => (
                <EmptyState
                  title={t("catalog.combinations.emptyTitle")}
                  message={t("catalog.combinations.emptyMessage")}
                />
              )}
            >
              {(combination) => (
                <Button
                  testID={`combination-${combination().id}`}
                  onPress={() => nav.push({ kind: "catalog.combination", id: combination().id })}
                  class="min-h-16 flex-row items-center gap-3 border-b border-border py-3 active:bg-muted"
                >
                  <View class="flex-1 gap-1">
                    <Text class="text-base font-medium text-foreground">{combination().name}</Text>
                    <Text class="text-sm text-muted-foreground line-clamp-2">
                      {combination()
                        .serviceIds.map((id) => names().get(id) ?? "?")
                        .join(" + ")}
                    </Text>
                    <View class="flex-row flex-wrap gap-1.5">
                      <If when={!combination().active}>
                        <Pill label={t("catalog.combinations.inactive")} />
                      </If>
                      <If when={combination().fixedTerms}>
                        <Pill tone="accent" label={t("catalog.combinations.fixed")} />
                      </If>
                      <If when={combination().active && !combination().bookable}>
                        <Pill tone="warning" label={t("catalog.combinations.notBookable")} />
                      </If>
                    </View>
                  </View>
                  <Text class="text-2xl text-muted-foreground">›</Text>
                </Button>
              )}
            </List>
          </If>
        </If>
      </If>
    </Page>
  );
}

interface Draft {
  name: string;
  description: string;
  serviceIds: string[];
  active: boolean;
  fixed: boolean;
  /** Typed price per service id. */
  prices: Record<string, string>;
  staffIds: string[];
  onlineBooking: boolean;
}

function draftOf(combination: ServiceCombination | undefined): Draft {
  const terms = combination?.fixedTerms;
  return {
    name: combination?.name ?? "",
    description: combination?.description ?? "",
    serviceIds: [...(combination?.serviceIds ?? [])],
    active: combination?.active ?? true,
    fixed: Boolean(terms),
    prices: Object.fromEntries(
      (combination?.serviceIds ?? []).map((id, i) => [
        id,
        terms?.pricesCents[i] !== undefined ? centsToInput(terms.pricesCents[i] as number) : "",
      ]),
    ),
    staffIds: [...(terms?.staffIds ?? [])],
    onlineBooking: terms?.onlineBooking ?? true,
  };
}

export function CombinationEditor(props: { id?: string }) {
  const nav = useNav();
  const canEdit = () => permissions()?.editCatalog === true;
  const draft = signal<Draft | null>(null);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const reloaded = signal(false);
  // One key per new combination: a retry after a lost answer does not add it twice.
  const key = newKey();
  let resetOnLoad = true;

  const data = resource(
    () => (canEdit() ? 1 : null),
    async () => {
      const loaded = await loadAll();
      if (resetOnLoad) {
        resetOnLoad = false;
        const current = props.id ? loaded.combinations.find((c) => c.id === props.id) : undefined;
        draft.set(props.id && !current ? null : draftOf(current));
      }
      return loaded;
    },
  );
  const combination = computed(() =>
    props.id ? data()?.combinations.find((c) => c.id === props.id) : undefined,
  );
  const services = computed(() =>
    (data()?.services ?? []).filter(
      (s) => (s.active && s.catalog?.kind !== "addon") || draft()?.serviceIds.includes(s.id),
    ),
  );
  const byId = computed(() => new Map((data()?.services ?? []).map((s) => [s.id, s])));
  const staff = computed(() =>
    (data()?.staff ?? []).filter((m) => m.active || draft()?.staffIds.includes(m.id)),
  );
  const currency = () => data()?.services[0]?.currency ?? "EUR";
  const total = computed(() => {
    const d = draft();
    if (!d) return null;
    const cents = d.serviceIds.map((id) => parsePrice(d.prices[id] ?? ""));
    return cents.every((c) => c !== null)
      ? cents.reduce((sum: number, c) => sum + (c ?? 0), 0)
      : null;
  });

  const patch = (changes: Partial<Draft>) => {
    const current = draft();
    if (current) draft.set({ ...current, ...changes });
  };

  function toggleService(service: AdminService) {
    const d = draft();
    if (!d) return;
    if (d.serviceIds.includes(service.id)) {
      patch({ serviceIds: d.serviceIds.filter((id) => id !== service.id) });
      return;
    }
    patch({
      serviceIds: [...d.serviceIds, service.id],
      prices: {
        ...d.prices,
        [service.id]: d.prices[service.id] || centsToInput(service.priceCents),
      },
    });
  }

  function validate(d: Draft): string | null {
    if (!d.name.trim()) return t("catalog.combination.nameRequired");
    if (d.serviceIds.length < 2) return t("catalog.combination.servicesRequired");
    if (d.fixed) {
      if (d.serviceIds.some((id) => parsePrice(d.prices[id] ?? "") === null))
        return t("catalog.combination.pricesRequired");
      if (d.staffIds.length === 0) return t("catalog.combination.staffRequired");
    }
    return null;
  }

  async function save() {
    const d = draft();
    if (!d || busy()) return;
    const invalid = validate(d);
    if (invalid) {
      failure.set(invalid);
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    reloaded.set(false);
    const body = {
      name: d.name.trim(),
      description: d.description.trim() || null,
      serviceIds: d.serviceIds,
      active: d.active,
      fixedTerms: d.fixed
        ? {
            onlineBooking: d.onlineBooking,
            pricesCents: d.serviceIds.map((id) => parsePrice(d.prices[id] ?? "") ?? 0),
            staffIds: d.staffIds,
          }
        : null,
    };
    try {
      const existing = combination();
      if (existing)
        await requireApi().combinations.update(existing.id, { ...body, version: existing.version });
      else await requireApi().combinations.create({ ...body, idempotencyKey: key });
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
      busy.set(false);
    }
  }

  return (
    <Page
      testID="catalog-combination"
      title={props.id ? t("catalog.combination.editTitle") : t("catalog.combination.newTitle")}
    >
      <If when={canEdit()} else={<EmptyState title={t("catalog.noAccessTitle")} />}>
        <If
          when={!(data.error() && !data())}
          else={<ErrorState error={data.error()} onRetry={data.refetch} />}
        >
          <If
            when={!(props.id && data() && !combination())}
            else={<EmptyState title={t("errors.notFound")} />}
          >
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
                  <Card class="gap-4 p-4">
                    <TextField
                      testID="combination-name"
                      label={t("catalog.combination.name")}
                      value={d().name}
                      onChange={(name) => patch({ name })}
                      maxLength={120}
                    />
                    <TextField
                      testID="combination-description"
                      label={t("catalog.combination.description")}
                      value={d().description}
                      onChange={(description) => patch({ description })}
                      placeholder={t("catalog.optional")}
                      multiline
                      maxLength={1000}
                    />
                  </Card>

                  <SectionTitle>{t("catalog.combination.servicesSection")}</SectionTitle>
                  <Card class="gap-3 p-4">
                    <Text class="text-sm text-muted-foreground">
                      {t("catalog.combination.servicesHint")}
                    </Text>
                    <If when={d().serviceIds.length > 0}>
                      <Text class="text-sm font-medium text-foreground">
                        {d()
                          .serviceIds.map((id, i) => `${i + 1}. ${byId().get(id)?.name ?? "?"}`)
                          .join("   ")}
                      </Text>
                    </If>
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={services()}>
                        {(service) => (
                          <Chip
                            testID={`combination-service-${service().id}`}
                            label={service().name}
                            selected={d().serviceIds.includes(service().id)}
                            onPress={() => toggleService(service())}
                          />
                        )}
                      </Each>
                    </View>
                  </Card>

                  <SectionTitle>{t("catalog.combination.priceSection")}</SectionTitle>
                  <Card>
                    <Toggle
                      testID="combination-fixed"
                      label={t("catalog.combination.fixed")}
                      hint={t("catalog.combination.fixedHint")}
                      checked={d().fixed}
                      onChange={(fixed) => patch({ fixed })}
                    />
                    <If when={d().fixed}>
                      <View class="gap-4 border-t border-border p-4">
                        <Each of={d().serviceIds}>
                          {(id) => (
                            <TextField
                              testID={`combination-price-${id()}`}
                              label={t("catalog.combination.priceOf", {
                                name: byId().get(id())?.name ?? "?",
                              })}
                              value={d().prices[id()] ?? ""}
                              onChange={(value) =>
                                patch({ prices: { ...d().prices, [id()]: value } })
                              }
                              keyboardType="decimal-pad"
                              maxLength={12}
                            />
                          )}
                        </Each>
                        <If when={total() !== null && d().serviceIds.length > 0}>
                          <Text class="text-base font-semibold text-foreground">
                            {t("catalog.combination.total", {
                              price: formatMoney(total() ?? 0, currency(), displayLocale()),
                            })}
                          </Text>
                        </If>
                        <Text class="text-sm font-medium text-foreground">
                          {t("catalog.combination.staff")}
                        </Text>
                        <View class="flex-row flex-wrap gap-2">
                          <Each of={staff()}>
                            {(member: () => AdminStaff) => (
                              <Chip
                                testID={`combination-staff-${member().id}`}
                                label={member().displayName}
                                selected={d().staffIds.includes(member().id)}
                                onPress={() =>
                                  patch({
                                    staffIds: d().staffIds.includes(member().id)
                                      ? d().staffIds.filter((x) => x !== member().id)
                                      : [...d().staffIds, member().id],
                                  })
                                }
                              />
                            )}
                          </Each>
                        </View>
                      </View>
                      <View class="ml-4 h-px bg-border" />
                      <Toggle
                        testID="combination-online"
                        label={t("catalog.combination.online")}
                        checked={d().onlineBooking}
                        onChange={(onlineBooking) => patch({ onlineBooking })}
                      />
                    </If>
                  </Card>

                  <Card>
                    <Toggle
                      testID="combination-active"
                      label={t("catalog.combination.active")}
                      hint={t("catalog.combination.activeHint")}
                      checked={d().active}
                      onChange={(active) => patch({ active })}
                    />
                  </Card>

                  <FormFailure text={failure()} />
                  <ActionButton
                    testID="combination-save"
                    label={props.id ? t("catalog.save") : t("catalog.combination.create")}
                    busy={busy()}
                    onPress={() => void save()}
                  />
                </Scroll>
              )}
            </If>
          </If>
        </If>
      </If>
    </Page>
  );
}
