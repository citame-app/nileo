/**
 * Finds anything from one box, like Ctrl+K on the web and the desktop: the app's pages, clients,
 * services, team, products, sold passes and gift cards. Each group appears only to whoever can
 * open what it leads to; a group that fails to load is left out rather than blocking the rest.
 */
import { computed, effect, resource, Scroll, signal, Text, untracked, View } from "nsh";
import { NavPage } from "nsh/base";
import { t } from "nsh/i18n";
import { requireApi } from "../data/api";
import { displayLocale } from "../data/preferences";
import { permissions } from "../data/workspace";
import { formatMoney } from "../format";
import { type Route, useNav } from "../nav";
import {
  Card,
  Divider,
  EmptyState,
  PAGE_HEADER,
  PageTitle,
  Row,
  Screen,
  SectionTitle,
} from "../ui/kit";
import { SearchField } from "./business/parts";

const SEARCH_DELAY_MS = 250;
const LIMIT = 5;

type Hit = { key: string; title: string; subtitle?: string; route: Route };
type Group = { id: string; title: string; hits: Hit[] };
type Access = NonNullable<ReturnType<typeof permissions>>;

/** Lower case without accents, so "peluqueria" finds "Peluquería". */
export function fold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

const matches = (text: string | null | undefined, query: string) =>
  Boolean(text) && fold(text ?? "").includes(query);

/** The pages the More tab opens, each with who can open it. */
type Key = Parameters<typeof t>[0];

const PLACES: { key: Key; route: Route; allowed: (access: Access) => boolean }[] = [
  { key: "tabs.clients", route: { kind: "clients" }, allowed: (a) => a.clients },
  {
    key: "more.waitlist",
    route: { kind: "waitlist" },
    allowed: (a) => a.editCalendar && a.clients,
  },
  { key: "more.messages", route: { kind: "messages" }, allowed: (a) => a.clients },
  { key: "money.sale.title", route: { kind: "money.sale" }, allowed: (a) => a.commerce },
  { key: "money.unpaid.title", route: { kind: "money.unpaid" }, allowed: (a) => a.commerce },
  { key: "money.receipts.title", route: { kind: "money.receipts" }, allowed: (a) => a.commerce },
  { key: "money.register.title", route: { kind: "money.register" }, allowed: (a) => a.manageCash },
  {
    key: "money.payouts.title",
    route: { kind: "money.payouts" },
    allowed: (a) => a.financialReports,
  },
  { key: "sales.gift.title", route: { kind: "sales.giftCards" }, allowed: (a) => a.commerce },
  { key: "sales.passes.title", route: { kind: "sales.passes" }, allowed: (a) => a.commerce },
  { key: "sales.rewards.title", route: { kind: "sales.rewards" }, allowed: (a) => a.commerce },
  {
    key: "catalog.services.title",
    route: { kind: "catalog.services" },
    allowed: (a) => a.editCatalog,
  },
  {
    key: "catalog.combinations.title",
    route: { kind: "catalog.combinations" },
    allowed: (a) => a.editCatalog,
  },
  {
    key: "catalog.resources.title",
    route: { kind: "catalog.resources" },
    allowed: (a) => a.editCatalog,
  },
  {
    key: "catalog.peak.title",
    route: { kind: "catalog.peakPrices" },
    allowed: (a) => a.editCatalog,
  },
  { key: "catalog.team.title", route: { kind: "catalog.team" }, allowed: (a) => a.editSchedules },
  {
    key: "business.reports.title",
    route: { kind: "business.reports" },
    allowed: (a) => a.financialReports,
  },
  {
    key: "business.finance.title",
    route: { kind: "business.finance" },
    allowed: (a) => a.financialReports,
  },
  {
    key: "business.atRisk.title",
    route: { kind: "business.atRisk" },
    allowed: (a) => a.financialReports && a.clients,
  },
  {
    key: "business.commissions.title",
    route: { kind: "business.commissions" },
    allowed: (a) => a.financialReports && a.commerce,
  },
  {
    key: "business.profit.title",
    route: { kind: "business.profitability" },
    allowed: (a) => a.financialReports && a.commerce,
  },
  {
    key: "business.reviews.title",
    route: { kind: "business.reviews" },
    allowed: (a) => a.editCatalog,
  },
  {
    key: "business.campaigns.title",
    route: { kind: "business.campaigns" },
    allowed: (a) => a.editCatalog,
  },
  {
    key: "business.portfolio.title",
    route: { kind: "business.portfolio" },
    allowed: (a) => a.editCatalog,
  },
  {
    key: "business.inventory.title",
    route: { kind: "business.inventory" },
    allowed: (a) => a.readInventory,
  },
  {
    key: "business.stockTakes.title",
    route: { kind: "business.stockTakes" },
    allowed: (a) => a.readInventory,
  },
  {
    key: "settings.profile.title",
    route: { kind: "settings.profile" },
    allowed: (a) => a.manageSettings,
  },
  {
    key: "settings.booking.title",
    route: { kind: "settings.booking" },
    allowed: (a) => a.manageSettings,
  },
  {
    key: "settings.notifications.title",
    route: { kind: "settings.notifications" },
    allowed: (a) => a.manageSettings,
  },
  {
    key: "settings.fiscal.title",
    route: { kind: "settings.fiscal" },
    allowed: (a) => a.manageSettings || a.commerce,
  },
];

/** A best-effort read: a failure leaves its group out. */
const quietly = <T,>(load: () => Promise<T>) => load().catch(() => null);

export function Search() {
  const nav = useNav();
  const typed = signal("");
  const query = signal("");
  effect(() => {
    const next = fold(typed());
    const timer = setTimeout(() => {
      if (untracked(query) !== next) query.set(next);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });
  const access = () => permissions();
  const raw = () => typed().trim();
  const active = () => query().length >= 2;

  // Lists the app reads whole once, filtered here as the person types.
  const services = resource(
    () => (access()?.editCatalog ? 1 : null),
    () => quietly(async () => (await requireApi().services()).services),
  );
  const team = resource(
    () => (access()?.editSchedules ? 1 : null),
    () => quietly(async () => (await requireApi().admin.staff.list()).staff),
  );
  // What the server searches, once typing pauses.
  const clients = resource(
    () => (active() && access()?.clients ? query() : null),
    (_, { signal: abort }) =>
      quietly(() =>
        requireApi().admin.clients.list(
          { search: untracked(raw), page: 1, pageSize: LIMIT, sort: "name", order: "asc" },
          abort,
        ),
      ),
  );
  const products = resource(
    () => (active() && access()?.readInventory ? query() : null),
    (_, { signal: abort }) =>
      quietly(() =>
        requireApi().inventory.list({ search: untracked(raw), pageSize: LIMIT }, abort),
      ),
  );
  const passes = resource(
    () => (active() && access()?.commerce ? query() : null),
    () => quietly(() => requireApi().passes.list("admin", 1, untracked(raw))),
  );
  const giftCards = resource(
    () => (active() && access()?.commerce ? query() : null),
    () => quietly(() => requireApi().giftCards.list("admin", 1, untracked(raw))),
  );

  const groups = computed((): Group[] => {
    const current = access();
    if (!current) return [];
    const q = query();
    const locale = displayLocale();
    const places = PLACES.filter((place) => place.allowed(current))
      .map((place) => ({ key: `place:${place.key}`, title: t(place.key), route: place.route }))
      .filter((hit) => !q || matches(hit.title, q));
    const all: Group[] = [
      { id: "places", title: t("search.places"), hits: q ? places.slice(0, 4) : places },
    ];
    if (!active()) return all;
    all.push(
      {
        id: "clients",
        title: t("search.clients"),
        hits: (clients()?.clients ?? []).map((client) => ({
          key: `client:${client.id}`,
          title: client.name,
          subtitle: client.phone ?? client.email ?? undefined,
          route: { kind: "client", id: client.id },
        })),
      },
      {
        id: "services",
        title: t("search.services"),
        hits: (services() ?? [])
          .filter((service) => matches(service.name, q))
          .slice(0, LIMIT)
          .map((service) => ({
            key: `service:${service.id}`,
            title: service.name,
            subtitle: formatMoney(service.priceCents, service.currency, locale),
            route: { kind: "catalog.service", id: service.id },
          })),
      },
      {
        id: "team",
        title: t("search.team"),
        hits: (team() ?? [])
          .filter((member) => matches(member.displayName, q) || matches(member.jobTitle, q))
          .slice(0, LIMIT)
          .map((member) => ({
            key: `staff:${member.id}`,
            title: member.displayName,
            subtitle: member.active ? (member.jobTitle ?? undefined) : t("search.inactive"),
            route: { kind: "catalog.member", id: member.id },
          })),
      },
      {
        id: "products",
        title: t("search.products"),
        hits: (products()?.products ?? []).map((product) => ({
          key: `product:${product.id}`,
          title: product.name,
          subtitle: product.sku ?? undefined,
          route: { kind: "business.product", id: product.id },
        })),
      },
      {
        id: "passes",
        title: t("search.passes"),
        hits: (passes()?.passes ?? []).slice(0, LIMIT).map((pass) => ({
          key: `pass:${pass.id}`,
          title: pass.clientName ? `${pass.name} · ${pass.clientName}` : pass.name,
          route: { kind: "sales.pass", id: pass.id },
        })),
      },
      {
        id: "gift-cards",
        title: t("search.giftCards"),
        hits: (giftCards()?.cards ?? []).slice(0, LIMIT).map((card) => ({
          key: `gift:${card.id}`,
          title: card.label,
          subtitle: t("search.giftBalance", {
            amount: formatMoney(card.availableCents, card.currency, locale),
          }),
          route: { kind: "sales.giftCard", id: card.id },
        })),
      },
    );
    return all.filter((group) => group.hits.length > 0);
  });

  return (
    <NavPage
      testID="search"
      headerTitle={<PageTitle>{t("search.title")}</PageTitle>}
      headerClass={PAGE_HEADER}
      header={
        <View class="border-b border-border px-4 py-3">
          <Text class="text-xl font-display font-semibold text-foreground">{t("search.title")}</Text>
        </View>
      }
    >
      <Screen>
        <View class="px-4 pt-3">
          <SearchField
            testID="search-input"
            value={typed()}
            onChange={typed.set}
            placeholder={t("search.placeholder")}
          />
        </View>
        <Scroll class="flex-1" contentClass="p-4 pb-12" keyboardShouldPersistTaps="handled">
          <If
            when={groups().length > 0}
            else={<EmptyState title={t("search.empty")} message={t("search.emptyHint")} />}
          >
            <Each of={groups()}>
              {(group) => (
                <View testID={`search-group-${group().id}`}>
                  <SectionTitle>{group().title}</SectionTitle>
                  <Card>
                    <Each of={group().hits}>
                      {(hit, index) => (
                        <View>
                          <If when={index() > 0}>
                            <Divider />
                          </If>
                          <Row
                            testID={`search-${hit().key}`}
                            title={hit().title}
                            subtitle={hit().subtitle}
                            onPress={() => nav.push(hit().route)}
                          />
                        </View>
                      )}
                    </Each>
                  </Card>
                </View>
              )}
            </Each>
          </If>
        </Scroll>
      </Screen>
    </NavPage>
  );
}
