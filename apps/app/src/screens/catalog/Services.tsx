/**
 * The salon's services by category: search them, see the archived ones, open one to edit it or add
 * a new one. Variants and extras show under their own pills.
 */
import type { AdminService } from "@sob/contracts";
import { computed, effect, List, resource, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions } from "../../data/workspace";
import { formatMoney } from "../../format";
import { useNav } from "../../nav";
import { EmptyState, ErrorState, Loading, Pill, Segmented, HeaderActions } from "../../ui/kit";
import { AddButton, catalogRevision, formatDuration, Page } from "./shared";

type Filter = "active" | "archived";
type Item = { kind: "category"; name: string } | { kind: "service"; service: AdminService };

const SEARCH_DELAY_MS = 300;

/** Lowercase without accents, for searching "depilacion" as "Depilación". */
export const plain = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** "25,00 €", "Desde 25,00 €", "Precio variable", "Gratis". */
export function priceText(service: Pick<AdminService, "priceCents" | "priceType" | "currency">) {
  const money = formatMoney(service.priceCents, service.currency, displayLocale());
  switch (service.priceType ?? "fixed") {
    case "from":
      return t("catalog.services.priceFrom", { price: money });
    case "variable":
      return t("catalog.services.priceVariable");
    case "free":
      return t("catalog.services.priceFree");
    case "hidden":
      return t("catalog.services.priceHidden", { price: money });
    default:
      return money;
  }
}

export function Services() {
  const nav = useNav();
  const canEdit = () => permissions()?.editCatalog === true;
  const filter = signal<Filter>("active");
  const typed = signal("");
  const search = signal("");

  effect(() => {
    const text = typed();
    const timer = setTimeout(() => search.set(plain(text.trim())), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  const services = resource(
    () => (canEdit() ? catalogRevision() + 1 : null),
    async (_revision, { signal: abort }) =>
      (await requireApi().admin.services.list(abort)).services,
  );

  const items = computed((): Item[] => {
    const all = services() ?? [];
    const wanted = all.filter(
      (s) =>
        (filter() === "active" ? s.active : !s.active) &&
        (!search() ||
          plain(`${s.name} ${s.category ?? ""} ${s.description ?? ""}`).includes(search())),
    );
    const groups = new Map<string, AdminService[]>();
    for (const service of wanted) {
      const name = service.category ?? "";
      groups.set(name, [...(groups.get(name) ?? []), service]);
    }
    const names = [...groups.keys()].sort((a, b) =>
      a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, displayLocale()),
    );
    return names.flatMap((name) => [
      { kind: "category" as const, name: name || t("catalog.services.noCategory") },
      ...(groups.get(name) ?? [])
        .sort(
          (a, b) =>
            (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
            a.name.localeCompare(b.name, displayLocale()),
        )
        .map((service) => ({ kind: "service" as const, service })),
    ]);
  });

  const parentName = (service: AdminService) => {
    if (service.catalog?.kind !== "variant") return undefined;
    const parentId = service.catalog.parentServiceId;
    return services()?.find((s) => s.id === parentId)?.name;
  };

  const add = () => (
    <HeaderActions when={canEdit()}>
      <AddButton
        testID="service-add"
        label={t("catalog.services.add")}
        onPress={() => nav.push({ kind: "catalog.service" })}
      />
    </HeaderActions>
  );

  return (
    <Page testID="catalog-services" title={t("catalog.services.title")} right={add()}>
      <If when={permissions()} else={<Loading />}>
        <If
          when={canEdit()}
          else={
            <EmptyState title={t("catalog.noAccessTitle")} message={t("catalog.noAccessMessage")} />
          }
        >
          <View class="gap-2 px-4 pb-2 pt-3">
            <Input
              testID="service-search"
              accessibilityLabel={t("catalog.services.search")}
              value={typed()}
              onChange={(event) => typed.set(event.value)}
              placeholder={t("catalog.services.search")}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
              class="min-h-12 rounded-(--radius-lg) border border-input bg-card px-3 text-base text-foreground placeholder:text-muted-foreground"
            />
            <Segmented<Filter>
              options={[
                { value: "active", label: t("catalog.services.active") },
                { value: "archived", label: t("catalog.services.archived") },
              ]}
              value={filter()}
              onChange={(value) => filter.set(value)}
            />
          </View>
          <If
            when={!(services.error() && !services())}
            else={<ErrorState error={services.error()} onRetry={services.refetch} />}
          >
            <If when={services()} else={<Loading />}>
              <List
                testID="services-list"
                each={items()}
                keyExtractor={(item) =>
                  item.kind === "category" ? `category:${item.name}` : item.service.id
                }
                estimatedItemSize={64}
                refreshing={services.loading() && services() !== undefined}
                onRefresh={services.refetch}
                style={{ flex: 1 }}
                contentClass="px-4 pb-8"
                empty={() => (
                  <If
                    when={search()}
                    else={
                      <EmptyState
                        title={
                          filter() === "active"
                            ? t("catalog.services.emptyTitle")
                            : t("catalog.services.noArchivedTitle")
                        }
                        message={
                          filter() === "active" ? t("catalog.services.emptyMessage") : undefined
                        }
                      />
                    }
                  >
                    <EmptyState
                      title={t("catalog.noResultsTitle")}
                      message={t("catalog.noResultsMessage", { query: typed().trim() })}
                    />
                  </If>
                )}
              >
                {(item) => (
                  <If
                    when={item().kind === "service"}
                    else={
                      <Text class="pb-1 pt-5 text-sm font-semibold text-muted-foreground">
                        {item().kind === "category" ? (item() as { name: string }).name : ""}
                      </Text>
                    }
                  >
                    <ServiceRow
                      service={(item() as { service: AdminService }).service}
                      parentName={parentName((item() as { service: AdminService }).service)}
                      onPress={(id) => nav.push({ kind: "catalog.service", id })}
                    />
                  </If>
                )}
              </List>
            </If>
          </If>
        </If>
      </If>
    </Page>
  );
}

function ServiceRow(props: {
  service: AdminService;
  parentName?: string;
  onPress: (id: string) => void;
}) {
  const details = () =>
    [formatDuration(props.service.durationMinutes), priceText(props.service)].join(" · ");
  return (
    <Button
      testID={`service-${props.service.id}`}
      onPress={() => props.onPress(props.service.id)}
      class="min-h-16 flex-row items-center gap-3 border-b border-border py-3 active:bg-muted"
    >
      <View class="flex-1 gap-1">
        <Text class="text-base font-medium text-foreground line-clamp-2">{props.service.name}</Text>
        <Text class="text-sm text-muted-foreground">{details()}</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <If when={props.service.catalog?.kind === "variant"}>
            <Pill
              tone="accent"
              label={
                props.parentName
                  ? t("catalog.services.variantOf", { name: props.parentName })
                  : t("catalog.services.variant")
              }
            />
          </If>
          <If when={props.service.catalog?.kind === "addon"}>
            <Pill tone="accent" label={t("catalog.services.addon")} />
          </If>
          <If when={props.service.onlineBooking === false}>
            <Pill label={t("catalog.services.notOnline")} />
          </If>
          <If when={props.service.active && props.service.staffIds.length === 0}>
            <Pill tone="warning" label={t("catalog.services.nobody")} />
          </If>
        </View>
      </View>
      <Text class="text-2xl text-muted-foreground">›</Text>
    </Button>
  );
}
