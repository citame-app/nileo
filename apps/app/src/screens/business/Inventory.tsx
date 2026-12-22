/**
 * Inventory: the products with their stock (searchable, or only the ones running low), one
 * product with its recent movements, and the centre's whole stock ledger. With permission to write
 * inventory, a product's stock is received, taken out (used, broken, expired) or counted; each
 * change sends the product version and inventory generation shown, so stock changed meanwhile is
 * reloaded instead of overwritten. Whole stock counts live in `StockTakes`. Purchase orders,
 * supplier receipts with several lines, lots, warehouses and transfers stay on the web. Products are
 * created and edited in `ProductEditor`.
 */
import type { Product } from "@sob/contracts";
import { computed, effect, List, resource, Scroll, signal, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { type Api, failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { me, permissions, timeZone } from "../../data/workspace";
import { formatDateTime, formatMoney } from "../../format";
import { useNav } from "../../nav";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  failureText,
  Loading,
  Pill,
  Row,
  SectionTitle,
  Segmented,
  HeaderActions,
} from "../../ui/kit";
import { ClientPicker } from "../sales/shared";
import { activeStaff, StaffChoice } from "../staff-choice";
import {
  Field,
  FormMessage,
  FormSheet,
  formatCount,
  HeaderButton,
  idempotencyKey,
  Kpi,
  KpiGrid,
  Notice,
  Page,
  SearchField,
  SheetActions,
  useSave,
} from "./parts";
import { parseQuantity } from "./period";
import { formatCentsString, formatMargin, movementNote } from "./product-costs";
import { ProductForm } from "./ProductEditor";

type Reviewed = Awaited<ReturnType<Api["inventory"]["get"]>>;
type MovementKind = "receive" | "consume" | "count";
type Filter = "all" | "low";

const SEARCH_DELAY_MS = 300;

/** Typed reason of a manual adjustment, as the web and desktop name it. */
export const reasonLabel = (code: string) => {
  switch (code) {
    case "receipt":
      return t("business.inventory.reason.receipt");
    case "internal_use":
      return t("business.inventory.reason.internalUse");
    case "breakage":
      return t("business.inventory.reason.breakage");
    case "expired":
      return t("business.inventory.reason.expired");
    case "gift":
      return t("business.inventory.reason.gift");
    case "count_correction":
      return t("business.inventory.reason.countCorrection");
    default:
      return t("business.inventory.reason.other");
  }
};

export const movementLabel = (kind: string) => {
  switch (kind) {
    case "opening":
      return t("business.inventory.kind.opening");
    case "receive":
      return t("business.inventory.kind.receive");
    case "consume":
      return t("business.inventory.kind.consume");
    case "count":
      return t("business.inventory.kind.count");
    case "sale":
      return t("business.inventory.kind.sale");
    case "return":
      return t("business.inventory.kind.return");
    case "transfer":
      return t("business.inventory.kind.transfer");
    default:
      return kind;
  }
};

const signed = (delta: number, locale: string) =>
  `${delta > 0 ? "+" : delta < 0 ? "−" : ""}${formatCount(Math.abs(delta), locale)}`;

export function Inventory(props: { lowStock?: boolean }) {
  const nav = useNav();
  const canSee = () => permissions()?.readInventory === true;
  const canWrite = () => permissions()?.writeInventory === true;
  const creating = signal(false);
  const typed = signal("");
  const query = signal({ search: "", filter: (props.lowStock ? "low" : "all") as Filter, page: 1 });

  effect(() => {
    const search = typed().trim();
    const timer = setTimeout(() => {
      if (untracked(query).search !== search) query.set({ ...untracked(query), search, page: 1 });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  let collected: Product[] = [];
  const list = resource(
    () => (canSee() ? query() : null),
    async (current, { signal: abort }) => {
      const result = await requireApi().inventory.list(
        {
          page: current.page,
          pageSize: 30,
          sort: current.filter === "low" ? "stock_asc" : "name_asc",
          ...(current.search ? { search: current.search } : {}),
          ...(current.filter === "low" ? { lowStock: true } : {}),
        },
        abort,
      );
      collected = current.page === 1 ? result.products : [...collected, ...result.products];
      return { ...result, products: collected };
    },
  );
  // The totals are a summary: without them the list still works.
  const report = resource(
    () => (canSee() ? true : null),
    () =>
      requireApi()
        .inventory.report({})
        .catch(() => null),
  );
  const hasMore = computed(() => {
    const current = list();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });

  function reload() {
    void report.refetch();
    if (untracked(query).page === 1) void list.refetch();
    else query.set({ ...untracked(query), page: 1 });
  }

  return (
    <Page
      testID="business-inventory"
      title={t("business.inventory.title")}
      headerRight={
        <HeaderActions when={canSee() && canWrite()}>
          <HeaderButton
            testID="new-product"
            label={t("business.product.newShort")}
            onPress={() => creating.set(true)}
          />
        </HeaderActions>
      }
    >
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.inventory.noAccess")}
            />
          </If>
        }
      >
        <View class="gap-3 px-4 pt-3">
          <View class="flex-row gap-3">
            <ActionButton
              testID="open-stock-counts"
              class="flex-1"
              tone="secondary"
              label={t("business.stockTakes.short")}
              onPress={() => nav.push({ kind: "business.stockTakes" })}
            />
            <ActionButton
              testID="open-ledger"
              class="flex-1"
              tone="secondary"
              label={t("business.inventory.movements")}
              onPress={() => nav.push({ kind: "business.ledger" })}
            />
          </View>
          <SearchField
            testID="inventory-search"
            value={typed()}
            onChange={typed.set}
            placeholder={t("business.inventory.search")}
          />
          <Segmented<Filter>
            options={[
              { value: "all", label: t("business.inventory.all") },
              {
                value: "low",
                label: report()?.lowStockProducts
                  ? t("business.inventory.lowCount", {
                      count: formatCount(report()?.lowStockProducts ?? 0, displayLocale()),
                    })
                  : t("business.inventory.low"),
              },
            ]}
            value={query().filter}
            onChange={(filter) => query.set({ ...untracked(query), filter, page: 1 })}
          />
        </View>
        <If
          when={!(list.error() && !list())}
          else={<ErrorState error={list.error()} onRetry={reload} />}
        >
          <If when={list()} else={<Loading />}>
            <List
              testID="inventory-list"
              each={list()?.products ?? []}
              keyExtractor={(product) => product.id}
              estimatedItemSize={72}
              refreshing={list.loading() && query().page === 1 && list() !== undefined}
              onRefresh={reload}
              onLoadMore={() => {
                if (hasMore() && !list.loading())
                  query.set({ ...untracked(query), page: untracked(query).page + 1 });
              }}
              style={{ flex: 1 }}
              contentClass="p-4 pb-12"
              separator={() => <Divider />}
              header={() => (
                <If when={report()}>
                  {(totals) => (
                    <Text class="px-1 pb-3 text-sm text-muted-foreground">
                      {t("business.inventory.summary", {
                        products: formatCount(totals().products, displayLocale()),
                        units: formatCount(totals().onHand, displayLocale()),
                      })}
                    </Text>
                  )}
                </If>
              )}
              empty={() => (
                <EmptyState
                  title={
                    query().search
                      ? t("business.inventory.noResults")
                      : query().filter === "low"
                        ? t("business.inventory.noLow")
                        : t("business.inventory.empty")
                  }
                  message={
                    query().filter === "low" && !query().search
                      ? t("business.inventory.noLowMessage")
                      : undefined
                  }
                  action={
                    canWrite() && query().filter === "all" && !query().search ? (
                      <ActionButton
                        label={t("business.product.new")}
                        onPress={() => creating.set(true)}
                      />
                    ) : undefined
                  }
                />
              )}
            >
              {(product) => (
                <Row
                  testID={`product-${product().id}`}
                  title={product().name}
                  subtitle={[product().sku, product().brand].filter(Boolean).join(" · ")}
                  trailing={
                    <View class="items-end gap-1">
                      <Text class="text-base font-semibold text-foreground">
                        {formatCount(product().stockOnHand, displayLocale())}
                      </Text>
                      <If when={product().lowStock}>
                        <Pill label={t("business.inventory.lowPill")} tone="warning" />
                      </If>
                    </View>
                  }
                  onPress={() => nav.push({ kind: "business.product", id: product().id })}
                />
              )}
            </List>
          </If>
        </If>
      </If>
      <FormSheet
        open={creating()}
        title={t("business.product.new")}
        onClose={() => creating.set(false)}
      >
        <If when={creating()}>
          <ProductForm
            product={null}
            onClose={() => creating.set(false)}
            onConflict={() => creating.set(false)}
            onSaved={(product) => {
              creating.set(false);
              reload();
              nav.push({ kind: "business.product", id: product.id });
            }}
          />
        </If>
      </FormSheet>
    </Page>
  );
}

export function ProductDetail(props: { id: string }) {
  const canSee = () => permissions()?.readInventory === true;
  const canWrite = () => permissions()?.writeInventory === true;
  const canCosts = () => permissions()?.readCosts === true;
  const product = resource(
    () => (canSee() ? props.id : null),
    (id) => requireApi().inventory.get(id),
  );
  const history = resource(
    () => (canSee() ? props.id : null),
    (id) => requireApi().inventory.movements(id, 1),
  );
  const moving = signal<MovementKind | null>(null);
  const editing = signal(false);
  const notice = signal<{ text: string; tone: "danger" | "success" } | null>(null);
  const locale = () => displayLocale();
  const money = (cents: number) => formatMoney(cents, "EUR", locale());

  function reload() {
    void product.refetch();
    void history.refetch();
  }

  const start = (kind: MovementKind) => {
    notice.set(null);
    moving.set(kind);
  };

  return (
    <Page testID="business-product" title={product()?.name ?? t("business.inventory.product")}>
      <If
        when={product()}
        else={
          <If when={product.error()} else={<Loading />}>
            <ErrorState error={product.error()} onRetry={reload} />
          </If>
        }
      >
        {(current) => (
          <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
            <If when={notice()}>
              {(shown) => (
                <Notice testID="product-notice" tone={shown().tone} text={shown().text} />
              )}
            </If>
            <View class="flex-row flex-wrap items-center gap-2">
              <Text class="text-sm text-muted-foreground">
                {[current().sku, current().brand, current().storageLocation]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <If when={current().lowStock}>
                <Pill label={t("business.inventory.lowPill")} tone="warning" />
              </If>
              <If when={!current().active}>
                <Pill label={t("business.inventory.inactive")} />
              </If>
            </View>
            <KpiGrid>
              <Kpi
                testID="product-on-hand"
                label={t("business.inventory.onHand")}
                value={formatCount(current().stockOnHand, locale())}
                hint={current().unitLabel}
              />
              <Kpi
                label={t("business.inventory.available")}
                value={formatCount(current().available, locale())}
                hint={
                  current().stockReserved
                    ? t("business.inventory.reserved", {
                        count: formatCount(current().stockReserved, locale()),
                      })
                    : undefined
                }
              />
            </KpiGrid>
            <Card>
              <Row
                title={t("business.inventory.threshold")}
                trailing={<Value text={formatCount(current().lowStockThreshold, locale())} />}
              />
              <If when={current().targetStock !== null && current().targetStock !== undefined}>
                <Divider />
                <Row
                  title={t("business.inventory.target")}
                  trailing={<Value text={formatCount(current().targetStock ?? 0, locale())} />}
                />
              </If>
              <Divider />
              <Row
                title={t("business.inventory.price")}
                trailing={<Value text={money(current().priceCents)} />}
              />
              <If when={canCosts() && current().costCents !== undefined}>
                <Divider />
                <Row
                  title={t("business.inventory.cost")}
                  trailing={
                    <Value
                      text={current().costCents === null ? "–" : money(current().costCents ?? 0)}
                    />
                  }
                />
              </If>
            </Card>
            <If when={current().costing}>
              {(costing) => (
                <Card>
                  <Row
                    testID="product-last-cost"
                    title={t("business.inventory.lastCost")}
                    subtitle={
                      costing().lastCostAt
                        ? formatDateTime(costing().lastCostAt ?? "", locale(), timeZone())
                        : undefined
                    }
                    trailing={
                      <Value
                        text={
                          costing().lastCostCents === null
                            ? "–"
                            : money(costing().lastCostCents ?? 0)
                        }
                      />
                    }
                  />
                  <Divider />
                  <Row
                    title={t("business.inventory.averageCost")}
                    trailing={
                      <Value
                        text={
                          costing().averageCostCents === null
                            ? "–"
                            : money(costing().averageCostCents ?? 0)
                        }
                      />
                    }
                  />
                  <Divider />
                  <Row
                    title={t("business.inventory.stockValue")}
                    trailing={
                      <Value
                        text={
                          costing().stockValueCents === null
                            ? "–"
                            : formatCentsString(costing().stockValueCents ?? "0", locale())
                        }
                      />
                    }
                  />
                  <Divider />
                  <Row
                    title={t("business.inventory.margin")}
                    trailing={
                      <Value
                        text={
                          costing().unitMarginCents === null
                            ? "–"
                            : formatMargin(costing().unitMarginCents ?? 0, money)
                        }
                      />
                    }
                  />
                </Card>
              )}
            </If>

            <If when={canWrite() && current().canManage !== false}>
              <View class="gap-2">
                <ActionButton
                  testID="product-edit"
                  tone="secondary"
                  label={t("business.product.edit")}
                  onPress={() => {
                    notice.set(null);
                    editing.set(true);
                  }}
                />
                <ActionButton
                  testID="product-receive"
                  label={t("business.inventory.receive")}
                  onPress={() => start("receive")}
                />
                <View class="flex-row gap-2">
                  <ActionButton
                    testID="product-consume"
                    class="flex-1"
                    tone="secondary"
                    label={t("business.inventory.consume")}
                    onPress={() => start("consume")}
                  />
                  <ActionButton
                    testID="product-count"
                    class="flex-1"
                    tone="secondary"
                    label={t("business.inventory.count")}
                    onPress={() => start("count")}
                  />
                </View>
              </View>
            </If>

            <SectionTitle>{t("business.inventory.recent")}</SectionTitle>
            <Card>
              <If
                when={history()}
                else={
                  <If when={history.error()} else={<Loading />}>
                    <ErrorState error={history.error()} onRetry={() => void history.refetch()} />
                  </If>
                }
              >
                {(loaded) => (
                  <If
                    when={loaded().movements.length}
                    else={<Row title={t("business.inventory.noMovements")} />}
                  >
                    <Each of={loaded().movements}>
                      {(movement, index) => (
                        <View>
                          <If when={index() > 0}>
                            <Divider />
                          </If>
                          <Row
                            title={movementLabel(movement().kind)}
                            subtitle={[
                              formatDateTime(movement().createdAt, locale(), timeZone()),
                              movement().reasonCode
                                ? reasonLabel(movement().reasonCode ?? "")
                                : null,
                              movementNote(movement()),
                              movement().clientName,
                              movement().staffName,
                              movement().warehouseName,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                            trailing={
                              <Text
                                class={`text-base font-semibold ${movement().quantityDelta < 0 ? "text-danger-fg" : "text-foreground"}`}
                              >
                                {signed(movement().quantityDelta, locale())}
                              </Text>
                            }
                          />
                        </View>
                      )}
                    </Each>
                  </If>
                )}
              </If>
            </Card>
            <Text class="px-1 pt-2 text-xs text-muted-foreground">
              {t("business.inventory.webOnly")}
            </Text>
          </Scroll>
        )}
      </If>
      <If when={product()}>
        {(current) => (
          <FormSheet
            open={editing()}
            title={t("business.product.edit")}
            onClose={() => editing.set(false)}
          >
            <If when={editing()}>
              <ProductForm
                product={current()}
                onClose={() => editing.set(false)}
                onConflict={(text) => {
                  editing.set(false);
                  notice.set({ tone: "danger", text });
                  reload();
                }}
                onSaved={(updated) => {
                  editing.set(false);
                  product.mutate({ ...current(), ...updated });
                  notice.set({ tone: "success", text: t("business.product.saved") });
                }}
              />
            </If>
          </FormSheet>
        )}
      </If>
      <If when={product()}>
        {(current) => (
          <FormSheet
            open={moving() !== null}
            title={
              moving() === "receive"
                ? t("business.inventory.receive")
                : moving() === "consume"
                  ? t("business.inventory.consume")
                  : t("business.inventory.count")
            }
            onClose={() => moving.set(null)}
          >
            <If when={moving()}>
              {(kind) => (
                <MovementForm
                  kind={kind()}
                  product={current()}
                  onClose={() => moving.set(null)}
                  onConflict={(text) => {
                    moving.set(null);
                    notice.set({ tone: "danger", text });
                    reload();
                  }}
                  onDone={(updated) => {
                    moving.set(null);
                    product.mutate(updated);
                    void history.refetch();
                    notice.set({
                      tone: "success",
                      text: t("business.inventory.saved", {
                        count: formatCount(updated.stockOnHand, locale()),
                      }),
                    });
                  }}
                />
              )}
            </If>
          </FormSheet>
        )}
      </If>
    </Page>
  );
}

function Value(props: { text: string }) {
  return <Text class="text-base font-semibold text-foreground">{props.text}</Text>;
}

function MovementForm(props: {
  kind: MovementKind;
  product: Reviewed;
  onClose: () => void;
  onConflict: (text: string) => void;
  onDone: (product: Reviewed) => void;
}) {
  const quantity = signal(props.kind === "count" ? String(props.product.stockOnHand) : "");
  const reason = signal("");
  // A salon use may name who it was for and who used it; both stay optional.
  const client = signal<{ id: string; name: string } | null>(null);
  const staffId = signal<string | null>(null);
  const staff = activeStaff(() => props.kind === "consume");
  // One key per opening: a retry after a lost answer moves the stock once.
  const key = idempotencyKey();
  const save = useSave(failureText);

  async function submit() {
    await save.run(async () => {
      const amount = parseQuantity(quantity());
      if (amount === null || (props.kind !== "count" && amount === 0))
        throw new FormMessage(t("business.inventory.quantityInvalid"));
      if (props.kind === "consume" && amount > props.product.stockOnHand)
        throw new FormMessage(t("business.inventory.notEnough"));
      const why = reason().trim();
      if (why.length < 3) throw new FormMessage(t("business.inventory.reasonShort"));
      const actor = me()?.user.id;
      try {
        const updated = await requireApi().inventory.move(props.product.id, {
          kind: props.kind,
          quantity: amount,
          reason: why,
          version: props.product.version,
          generation: props.product.inventoryGeneration,
          idempotencyKey: key,
          ...(actor ? { actorUserId: actor } : {}),
          ...(props.kind === "consume" && client() ? { clientId: client()?.id } : {}),
          ...(props.kind === "consume" && staffId() ? { staffId: staffId() ?? undefined } : {}),
          // A count of a product split across warehouses counts the main one, as the web does.
          ...(props.kind === "count" && props.product.stockAllocated
            ? { warehouseId: "main" }
            : {}),
        });
        props.onDone(updated);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (failureKind(error) === "conflict" || code === "sync_generation_changed") {
          Haptics.notification("error");
          props.onConflict(t("business.inventory.changed"));
          return false;
        }
        throw error;
      }
      return true;
    });
  }

  return (
    <View class="gap-4">
      <Text class="text-sm text-muted-foreground">
        {t("business.inventory.current", {
          name: props.product.name,
          count: formatCount(props.product.stockOnHand, displayLocale()),
        })}
      </Text>
      <Field
        testID="movement-quantity"
        label={
          props.kind === "count"
            ? t("business.inventory.counted")
            : t("business.inventory.quantity")
        }
        value={quantity()}
        onChange={quantity.set}
        keyboardType="number-pad"
      />
      <Field
        testID="movement-reason"
        label={t("business.inventory.reason")}
        value={reason()}
        onChange={reason.set}
        placeholder={
          props.kind === "receive"
            ? t("business.inventory.reasonReceive")
            : props.kind === "consume"
              ? t("business.inventory.reasonConsume")
              : t("business.inventory.reasonCount")
        }
        maxLength={300}
        autoCapitalize="sentences"
      />
      <If when={props.kind === "consume"}>
        <ClientPicker
          testID="movement-client"
          label={t("business.inventory.usageClient")}
          value={client()}
          onChange={client.set}
          optional
          disabled={save.busy()}
        />
        <If when={staff()}>
          {(members) => (
            <StaffChoice
              testID="movement-staff"
              label={t("business.inventory.usageStaff")}
              noneLabel={t("business.inventory.usageNobody")}
              staff={members()}
              value={staffId()}
              onChange={staffId.set}
              disabled={save.busy()}
            />
          )}
        </If>
      </If>
      <SheetActions
        testID="movement-save"
        saveLabel={t("business.save")}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
    </View>
  );
}

/** Every stock movement of the centre, newest first. */
export function Ledger() {
  const nav = useNav();
  const canSee = () => permissions()?.readInventory === true;
  const page = signal(1);
  type Entry = Awaited<ReturnType<Api["inventory"]["ledger"]>>["movements"][number];
  let collected: Entry[] = [];
  const ledger = resource(
    () => (canSee() ? page() : null),
    async (current, { signal: abort }) => {
      const result = await requireApi().inventory.ledger({ page: current, pageSize: 30 }, abort);
      collected = current === 1 ? result.movements : [...collected, ...result.movements];
      return { ...result, movements: collected };
    },
  );
  const hasMore = computed(() => {
    const current = ledger();
    return current
      ? current.pagination.page * current.pagination.pageSize < current.pagination.total
      : false;
  });
  function reload() {
    if (untracked(page) === 1) void ledger.refetch();
    else page.set(1);
  }
  return (
    <Page testID="business-ledger" title={t("business.inventory.movements")}>
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.inventory.noAccess")}
            />
          </If>
        }
      >
        <If
          when={!(ledger.error() && !ledger())}
          else={<ErrorState error={ledger.error()} onRetry={reload} />}
        >
          <If when={ledger()} else={<Loading />}>
            <List
              testID="ledger-list"
              each={ledger()?.movements ?? []}
              keyExtractor={(movement) => movement.id}
              estimatedItemSize={64}
              refreshing={ledger.loading() && page() === 1 && ledger() !== undefined}
              onRefresh={reload}
              onLoadMore={() => {
                if (hasMore() && !ledger.loading()) page.set(untracked(page) + 1);
              }}
              style={{ flex: 1 }}
              contentClass="p-4 pb-12"
              separator={() => <Divider />}
              empty={() => <EmptyState title={t("business.inventory.noMovements")} />}
            >
              {(movement) => (
                <Row
                  title={movement().productName}
                  subtitle={[
                    movementLabel(movement().kind),
                    formatDateTime(movement().createdAt, displayLocale(), timeZone()),
                    movement().reason,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  trailing={
                    <Text
                      class={`text-base font-semibold ${movement().quantityDelta < 0 ? "text-danger-fg" : "text-foreground"}`}
                    >
                      {signed(movement().quantityDelta, displayLocale())}
                    </Text>
                  }
                  onPress={() => nav.push({ kind: "business.product", id: movement().productId })}
                />
              )}
            </List>
          </If>
        </If>
      </If>
    </Page>
  );
}
