/**
 * Stock counts on the phone, the same numbered documents as the web and the desktop: the list
 * (drafts first), a new count for one warehouse, the draft with each product's photo and a field
 * for the units on the shelf, and the finished count with its differences. A draft started on one
 * device can be continued on another; finishing it records the differences and updates the stock.
 */
import type { StockTake, StockTakeSummary, WarehouseStock } from "@sob/contracts";
import {
  cleanup,
  computed,
  effect,
  Image,
  resource,
  Scroll,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { accessToken, account } from "../../auth/session";
import { failureKind, requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { dateIn, formatDay, formatMoney } from "../../format";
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
  Segmented,
  HeaderActions,
} from "../../ui/kit";
import {
  confirm,
  Field,
  FormMessage,
  FormSheet,
  formatCount,
  HeaderButton,
  Notice,
  Page,
  SearchField,
  SheetActions,
  useSave,
} from "./parts";
import {
  type CountedLine,
  countSummary,
  draftChanged,
  draftLines,
  lineState,
  nextDraft,
} from "./stock-take";

const SEARCH_DELAY_MS = 300;
const PAGE_SIZE = 50;

const signed = (value: number, locale: string) =>
  `${value > 0 ? "+" : value < 0 ? "−" : ""}${formatCount(Math.abs(value), locale)}`;

const warehouseLabel = (row: { warehouseName: string | null }) =>
  row.warehouseName ?? t("business.stockTakes.main");

/** Every count, drafts first; writers start a new one. */
export function StockTakes() {
  const nav = useNav();
  const canSee = () => permissions()?.readInventory === true;
  const canWrite = () => permissions()?.writeInventory === true;
  const creating = signal(false);
  const list = resource(
    () => (canSee() ? true : null),
    (_, { signal: abort }) => requireApi().inventory.stockTakes({ page: 1, pageSize: 50 }, abort),
  );
  const locale = () => displayLocale();
  return (
    <Page
      testID="business-stock-takes"
      title={t("business.stockTakes.title")}
      headerRight={
        <HeaderActions when={canWrite()}>
          <HeaderButton
            testID="stock-take-new"
            label={t("business.stockTakes.new")}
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
        <If
          when={list()}
          else={
            <If when={list.error()} else={<Loading />}>
              <ErrorState error={list.error()} onRetry={() => void list.refetch()} />
            </If>
          }
        >
          {(loaded) => (
            <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
              <Text class="px-1 text-sm text-muted-foreground">
                {t("business.stockTakes.lead")}
              </Text>
              <If
                when={loaded().stockTakes.length}
                else={<EmptyState title={t("business.stockTakes.none")} />}
              >
                <Card>
                  <Each of={loaded().stockTakes}>
                    {(row, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <SummaryRow
                          row={row()}
                          locale={locale()}
                          onPress={() => nav.push({ kind: "business.stockTake", id: row().id })}
                        />
                      </View>
                    )}
                  </Each>
                </Card>
              </If>
            </Scroll>
          )}
        </If>
      </If>
      <FormSheet
        open={creating()}
        title={t("business.stockTakes.new")}
        onClose={() => creating.set(false)}
      >
        <If when={creating()}>
          <NewStockTake
            onClose={() => creating.set(false)}
            onCreated={(id) => {
              creating.set(false);
              void list.refetch();
              nav.push({ kind: "business.stockTake", id });
            }}
          />
        </If>
      </FormSheet>
    </Page>
  );
}

function SummaryRow(props: { row: StockTakeSummary; locale: string; onPress: () => void }) {
  const canCosts = () => permissions()?.readCosts === true;
  return (
    <Row
      testID={`stock-take-${props.row.number}`}
      title={t("business.stockTakes.number", { number: props.row.number })}
      subtitle={[
        formatDay(props.row.countedOn, props.locale),
        warehouseLabel(props.row),
        t("business.stockTakes.products", {
          count: formatCount(props.row.lineCount, props.locale),
        }),
        props.row.note,
      ]
        .filter(Boolean)
        .join(" · ")}
      trailing={
        <If
          when={props.row.status === "finished"}
          else={<Pill label={t("business.stockTakes.draft")} tone="warning" />}
        >
          <View class="items-end">
            <Text class="text-base font-semibold text-foreground">
              {signed(props.row.differenceUnits ?? 0, props.locale)}
            </Text>
            <If when={canCosts() && typeof props.row.differenceCostCents === "number"}>
              <Text class="text-xs text-muted-foreground">
                {formatMoney(props.row.differenceCostCents ?? 0, "EUR", props.locale)}
              </Text>
            </If>
          </View>
        </If>
      }
      onPress={props.onPress}
    />
  );
}

function NewStockTake(props: { onClose: () => void; onCreated: (id: string) => void }) {
  const warehouses = resource(
    () => true,
    () => requireApi().inventory.warehouses(),
  );
  const warehouse = signal("main");
  const note = signal("");
  const save = useSave(failureText);

  async function submit() {
    await save.run(async () => {
      const reviewed = warehouses();
      if (!reviewed) throw new FormMessage(t("business.stockTakes.loading"));
      const created = await requireApi().inventory.saveStockTake(crypto.randomUUID(), {
        warehouseId: warehouse(),
        countedOn: dateIn(new Date(), timeZone()),
        includeEmpty: false,
        note: note().trim() || null,
        version: 0,
        generation: reviewed.generation,
        lines: [],
      });
      props.onCreated(created.id);
      return true;
    });
  }

  return (
    <View class="gap-4">
      <If when={warehouses()} else={<Loading />}>
        {(reviewed) => (
          <If when={reviewed().warehouses.filter((row) => row.active).length > 1}>
            <Segmented<string>
              options={reviewed()
                .warehouses.filter((row) => row.active)
                .map((row) => ({
                  value: row.id ?? "main",
                  label: row.name ?? t("business.stockTakes.main"),
                }))}
              value={warehouse()}
              onChange={warehouse.set}
            />
          </If>
        )}
      </If>
      <Field
        testID="stock-take-note"
        label={t("business.stockTakes.note")}
        value={note()}
        onChange={note.set}
        maxLength={500}
        autoCapitalize="sentences"
      />
      <SheetActions
        testID="stock-take-create"
        saveLabel={t("business.stockTakes.start")}
        busy={save.busy()}
        failure={save.failure()}
        onSave={() => void submit()}
        onCancel={props.onClose}
      />
    </View>
  );
}

/** One count: the draft to continue, or the finished document with its differences. */
export function StockTakeDetail(props: { id: string }) {
  const canSee = () => permissions()?.readInventory === true;
  const document = resource(
    () => (canSee() ? props.id : null),
    (id, { signal: abort }) => requireApi().inventory.stockTake(id, abort),
  );
  return (
    <Page
      testID="business-stock-take"
      title={
        document()
          ? t("business.stockTakes.number", { number: document()?.number ?? 0 })
          : t("business.stockTakes.title")
      }
    >
      <If
        when={document()}
        else={
          <If when={document.error()} else={<Loading />}>
            <ErrorState error={document.error()} onRetry={() => void document.refetch()} />
          </If>
        }
      >
        {(current) => (
          <If
            when={current().status === "draft" && permissions()?.writeInventory === true}
            else={<FinishedStockTake document={current()} />}
          >
            <DraftStockTake document={current()} onChanged={(next) => document.mutate(next)} />
          </If>
        )}
      </If>
    </Page>
  );
}

function FinishedStockTake(props: { document: StockTake }) {
  const locale = () => displayLocale();
  const canCosts = () => permissions()?.readCosts === true;
  return (
    <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
      <DocumentHeader document={props.document} />
      <If when={props.document.status === "finished"}>
        <Card>
          <Row
            title={t("business.stockTakes.difference")}
            trailing={
              <Text class="text-base font-semibold text-foreground">
                {signed(props.document.differenceUnits ?? 0, locale())}
              </Text>
            }
          />
          <If when={canCosts() && typeof props.document.differenceCostCents === "number"}>
            <Divider />
            <Row
              title={t("business.stockTakes.value")}
              subtitle={
                props.document.productsMissingCost
                  ? t("business.stockTakes.missingCost", {
                      count: formatCount(props.document.productsMissingCost, locale()),
                    })
                  : undefined
              }
              trailing={
                <Text class="text-base font-semibold text-foreground">
                  {formatMoney(props.document.differenceCostCents ?? 0, "EUR", locale())}
                </Text>
              }
            />
          </If>
        </Card>
      </If>
      <Card>
        <Each of={props.document.lines}>
          {(line, index) => (
            <View>
              <If when={index() > 0}>
                <Divider />
              </If>
              <View class="flex-row items-center gap-3 p-3">
                <ProductThumb
                  productId={line().productId}
                  name={line().name}
                  photoVersion={line().photoVersion}
                />
                <View class="flex-1">
                  <Text class="text-base text-foreground">{line().name}</Text>
                  <Text class="text-sm text-muted-foreground">
                    {t("business.stockTakes.line", {
                      expected: formatCount(line().expected, locale()),
                      counted: formatCount(line().counted, locale()),
                    })}
                  </Text>
                </View>
                <Text class="text-base font-semibold text-foreground">
                  {line().quantityDelta === null
                    ? ""
                    : line().quantityDelta === 0
                      ? t("business.stockTakes.matches")
                      : signed(line().quantityDelta ?? 0, locale())}
                </Text>
              </View>
            </View>
          )}
        </Each>
      </Card>
    </Scroll>
  );
}

function DocumentHeader(props: { document: StockTake }) {
  return (
    <View class="gap-1 px-1">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-sm text-muted-foreground">
          {[
            formatDay(props.document.countedOn, displayLocale()),
            warehouseLabel(props.document),
            props.document.updatedByName,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <If when={props.document.status === "draft"}>
          <Pill label={t("business.stockTakes.draft")} tone="warning" />
        </If>
      </View>
      <If when={props.document.note}>
        <Text class="text-sm text-foreground">{props.document.note}</Text>
      </If>
    </View>
  );
}

function DraftStockTake(props: { document: StockTake; onChanged: (next: StockTake) => void }) {
  const nav = useNav();
  const locale = () => displayLocale();
  const lines = signal(draftLines(props.document));
  const typed = signal("");
  const search = signal("");
  const notice = signal<{ text: string; tone: "danger" | "success" } | null>(null);
  const busy = signal(false);
  effect(() => {
    const value = typed().trim();
    const timer = setTimeout(() => {
      if (untracked(search) !== value) search.set(value);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });
  const stock = resource(
    () => ({ search: search() }),
    (current): Promise<WarehouseStock> =>
      requireApi().inventory.warehouseStock({
        warehouseId: props.document.warehouseId ?? "main",
        search: current.search,
        page: 1,
        pageSize: PAGE_SIZE,
        activeOnly: "1",
        ...(props.document.includeEmpty ? { includeEmpty: "1" as const } : {}),
      }),
  );
  const summary = computed(() => countSummary(lines().values()));
  const dirty = computed(() => draftChanged(props.document, lines()));

  function record(line: CountedLine) {
    const next = new Map(untracked(lines));
    if (line.counted.trim() === "") next.delete(line.productId);
    else next.set(line.productId, line);
    lines.set(next);
  }

  async function saveDraft(): Promise<StockTake> {
    const command = nextDraft(props.document, untracked(lines).values());
    if (!command) throw new FormMessage(t("business.stockTakes.fix"));
    return requireApi().inventory.saveStockTake(props.document.id, command);
  }

  async function run(action: () => Promise<void>) {
    if (busy()) return;
    busy.set(true);
    notice.set(null);
    try {
      await action();
      Haptics.notification("success");
    } catch (error) {
      Haptics.notification("error");
      const code = (error as { code?: string }).code;
      notice.set({
        tone: "danger",
        text:
          error instanceof FormMessage
            ? error.message
            : failureKind(error) === "conflict" || code === "sync_generation_changed"
              ? t("business.stockTakes.changed")
              : failureText(error),
      });
    } finally {
      busy.set(false);
    }
  }

  const save = () =>
    run(async () => {
      props.onChanged(await saveDraft());
      notice.set({ tone: "success", text: t("business.stockTakes.saved") });
    });

  async function finish() {
    const counted = untracked(summary);
    if (counted.counted === 0) {
      notice.set({ tone: "danger", text: t("business.stockTakes.nothing") });
      return;
    }
    const ok = await confirm({
      title: t("business.stockTakes.finishTitle"),
      message: t("business.stockTakes.finishMessage", {
        counted: formatCount(counted.counted, locale()),
        differences: formatCount(counted.differences, locale()),
      }),
      action: t("business.stockTakes.finish"),
    });
    if (!ok) return;
    await run(async () => {
      const saved = untracked(dirty) ? await saveDraft() : props.document;
      const finished = await requireApi().inventory.finishStockTake(props.document.id, {
        version: saved.version,
        generation: saved.generation,
      });
      props.onChanged(finished);
    });
  }

  async function remove() {
    const ok = await confirm({
      title: t("business.stockTakes.deleteTitle"),
      message: t("business.stockTakes.deleteMessage"),
      action: t("business.stockTakes.delete"),
      destructive: true,
    });
    if (!ok) return;
    await run(async () => {
      await requireApi().inventory.deleteStockTake(props.document.id, {
        version: props.document.version,
        generation: props.document.generation,
      });
      nav.pop();
    });
  }

  return (
    <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
      <DocumentHeader document={props.document} />
      <If when={notice()}>
        {(shown) => <Notice testID="stock-take-notice" tone={shown().tone} text={shown().text} />}
      </If>
      <SearchField
        testID="stock-take-search"
        value={typed()}
        onChange={typed.set}
        placeholder={t("business.inventory.search")}
      />
      <If
        when={stock()}
        else={
          <If when={stock.error()} else={<Loading />}>
            <ErrorState error={stock.error()} onRetry={() => void stock.refetch()} />
          </If>
        }
      >
        {(loaded) => (
          <If
            when={loaded().products.length}
            else={<EmptyState title={t("business.inventory.noResults")} />}
          >
            <Card>
              <Each of={loaded().products}>
                {(row, index) => {
                  const saved = () => lines().get(row().productId);
                  const line = (): CountedLine => {
                    const kept = saved();
                    return kept
                      ? { ...kept, reserved: row().reserved }
                      : {
                          productId: row().productId,
                          name: row().name,
                          sku: row().sku,
                          ...(row().photoVersion ? { photoVersion: row().photoVersion } : {}),
                          counted: "",
                          expected: row().onHand,
                          reserved: row().reserved,
                        };
                  };
                  return (
                    <View>
                      <If when={index() > 0}>
                        <Divider />
                      </If>
                      <CountRow
                        line={line()}
                        onChange={(counted) => record({ ...line(), counted })}
                      />
                    </View>
                  );
                }}
              </Each>
            </Card>
            <If when={loaded().pagination.total > loaded().products.length}>
              <Text class="px-1 text-xs text-muted-foreground">
                {t("business.stockTakes.more")}
              </Text>
            </If>
          </If>
        )}
      </If>
      <Text class="px-1 text-sm text-foreground">
        {t("business.stockTakes.summary", {
          counted: formatCount(summary().counted, locale()),
          differences: formatCount(summary().differences, locale()),
        })}
      </Text>
      <ActionButton
        testID="stock-take-finish"
        label={t("business.stockTakes.finish")}
        busy={busy()}
        disabled={summary().invalid > 0 || summary().counted === 0}
        onPress={() => void finish()}
      />
      <View class="flex-row gap-2">
        <ActionButton
          testID="stock-take-save"
          class="flex-1"
          tone="secondary"
          label={t("business.stockTakes.saveDraft")}
          disabled={busy() || summary().invalid > 0 || !dirty()}
          onPress={() => void save()}
        />
        <ActionButton
          testID="stock-take-delete"
          class="flex-1"
          tone="secondary"
          label={t("business.stockTakes.delete")}
          disabled={busy()}
          onPress={() => void remove()}
        />
      </View>
    </Scroll>
  );
}

function CountRow(props: { line: CountedLine; onChange: (counted: string) => void }) {
  const locale = () => displayLocale();
  const state = () => lineState(props.line);
  const status = () => {
    const current = state();
    switch (current.kind) {
      case "matches":
        return t("business.stockTakes.matches");
      case "difference":
        return signed(current.delta, locale());
      case "invalid":
        return t("business.stockTakes.invalid");
      case "belowReserved":
        return t("business.stockTakes.belowReserved", {
          count: formatCount(current.reserved, locale()),
        });
      default:
        return "";
    }
  };
  return (
    <View class="flex-row items-center gap-3 p-3">
      <ProductThumb
        productId={props.line.productId}
        name={props.line.name}
        photoVersion={props.line.photoVersion}
      />
      <View class="flex-1 gap-1">
        <Text class="text-base text-foreground">{props.line.name}</Text>
        <Text class="text-sm text-muted-foreground">
          {t("business.stockTakes.expected", {
            sku: props.line.sku,
            count: formatCount(props.line.expected, locale()),
          })}
        </Text>
        <Text
          class={`text-sm ${state().kind === "invalid" || state().kind === "belowReserved" ? "text-danger-fg" : "text-muted-foreground"}`}
        >
          {status()}
        </Text>
      </View>
      <View class="w-24">
        <Field
          testID={`count-${props.line.sku}`}
          label={t("business.stockTakes.counted")}
          value={props.line.counted}
          onChange={props.onChange}
          keyboardType="number-pad"
        />
      </View>
    </View>
  );
}

/** A product photo, fetched with the device's token: product images are not public. */
async function loadPhoto(productId: string, version: string): Promise<string> {
  const server = account()?.server;
  if (!server) throw new Error("Signed out");
  const url = `${server}/api/admin/inventory/products/${productId}/photo/${version}`;
  const send = async (refresh: boolean) => {
    const token = await accessToken(refresh);
    return fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return URL.createObjectURL(await response.blob());
}

function ProductThumb(props: {
  productId: string;
  name: string;
  photoVersion?: string | undefined;
}) {
  const src = resource(
    () => (props.photoVersion ? { id: props.productId, version: props.photoVersion } : null),
    (photo) => loadPhoto(photo.id, photo.version),
  );
  cleanup(() => {
    const url = src();
    if (url) URL.revokeObjectURL(url);
  });
  return (
    <If
      when={src()}
      else={
        <View class="size-12 items-center justify-center rounded-(--radius-md) bg-muted">
          <Text class="text-base font-semibold text-muted-foreground">
            {props.name.trim().charAt(0).toUpperCase()}
          </Text>
        </View>
      }
    >
      {(url) => (
        <Image
          src={url()}
          accessibilityLabel={props.name}
          style={{ objectFit: "contain" }}
          class="size-12 rounded-(--radius-md)"
        />
      )}
    </If>
  );
}
