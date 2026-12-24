import { ApiError, inventoryExportHref, stockLedgerExportHref } from "@sob/api-client";
import {
  type InventoryClassificationAssignment,
  type PackageContent,
  type Product,
  type ProductSort,
  packageContentSchema,
  permissionsFor,
  productSortSchema,
  type StaffAccessPreset,
  type StockLedgerQuery,
  stockMovementReasonCodeSchema,
  TAX_EXEMPTIONS,
  type UserRole,
} from "@sob/contracts";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type Dispatch,
  lazy,
  type SetStateAction,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Button, buttonClasses } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { EmptyState, ErrorState, Skeleton, useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { useInventoryLiveRevision } from "../calendar/live-provider";
import { UnsavedGuard } from "../unsaved-guard";
import { useDebounced } from "../use-debounced";
import {
  InventoryClassifications,
  ProductClassificationFields,
  useInventoryClassifications,
} from "./inventory-classifications";
import { InventoryCount } from "./inventory-count";
import { InventoryExpiry } from "./inventory-expiry";
import {
  type InventoryNavigation,
  type InventoryTab,
  inventoryGroupOf,
  inventoryGroups,
} from "./inventory-navigation";
import { InventoryOrders } from "./inventory-orders";
import { InventoryReceipts } from "./inventory-receipts";
import { InventoryShipments, useChainShipments } from "./inventory-shipments";
import { InventorySuppliers } from "./inventory-suppliers";
import { InventoryUsage } from "./inventory-usage";
import { centsInput, inputCents, stockValue } from "./money";
import { ProductBulkActions, ProductTable, shortSku } from "./product-bulk";
import {
  MovementReason,
  ProductChangeHistory,
  ProductCosting,
  SellProductButton,
  StockDot,
  stockLevel,
  unitName,
} from "./product-insights";
import { ProductPhoto, ProductPhotoEditor } from "./product-photo";
import { QuickStockAdjust } from "./quick-stock-adjust";
import { reorderQuantity } from "./reorder";
import { StockAdjustment } from "./stock-adjustment";

const InventoryWarehouses = lazy(async () => {
  const warehouse = await import("./inventory-warehouses");
  return { default: warehouse.InventoryWarehouses };
});

type LedgerView = {
  search: string;
  kind: StockLedgerQuery["kind"];
  reasonCode?: StockLedgerQuery["reasonCode"];
  warehouseId?: StockLedgerQuery["warehouseId"];
  page: number;
  anchor: StockLedgerQuery["anchor"];
  revision: number;
};
type LedgerPageKey = Omit<LedgerView, "search"> & { term: string };
const ledgerPageKey = (position: LedgerPageKey, liveRevision: number) =>
  ["inventory", "ledger", position, liveRevision] as const;

export function InventoryView({
  role,
  accessPreset,
  userId,
  navigation,
  onNavigation,
  onSell,
}: {
  role: UserRole;
  userId?: string;
  accessPreset?: StaffAccessPreset | null;
  navigation?: InventoryNavigation;
  onNavigation?: (navigation: InventoryNavigation, replace?: boolean) => void;
  /** Opens the point of sale with the product in the basket. */
  onSell?: (product: Product) => void;
}) {
  const { t, locale } = useI18n();
  const { readInventory, writeInventory, readCosts } = permissionsFor(role, accessPreset);
  const queries = useQueryClient();
  const [search, setSearch] = useState("");
  const term = useDebounced(search.trim(), 200);
  const [category, setCategory] = useState("");
  const [brand, setBrand] = useState("");
  const [subcategory, setSubcategory] = useState("");
  const classifications = useInventoryClassifications(readInventory);
  const [resellable, setResellable] = useState("");
  const [active, setActive] = useState<"active" | "inactive" | "all">("active");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<ProductSort>("name_asc");
  const facets = useQuery({
    queryKey: ["inventory", "facets"],
    queryFn: () => api().inventory.facets(),
    enabled: readInventory,
  });
  const [localNavigation, setLocalNavigation] = useState<InventoryNavigation>({});
  const activeNavigation = navigation ?? localNavigation;
  const go = onNavigation ?? setLocalNavigation;
  const section = activeNavigation.inventoryTab ?? "products";
  const [inventoryEditor, setInventoryEditor] = useState(false);
  const receiptId = activeNavigation.receipt ?? null;
  const currentSection =
    (section === "suppliers" || section === "count") && !writeInventory ? "products" : section;
  const [stockFilter, setStockFilter] = useState<{ section: string; lowOnly: boolean }>();
  const lowStock =
    stockFilter?.section === currentSection ? stockFilter.lowOnly : currentSection === "stock";
  const catalogueVisible = currentSection === "products" || currentSection === "stock";
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [kpisOpen, setKpisOpen] = useState(false);
  const filtersId = useId();
  const kpisId = useId();
  const activeFilterCount = [
    category,
    subcategory,
    brand,
    resellable,
    active !== "active",
    lowStock !== (currentSection === "stock"),
  ].filter(Boolean).length;
  const [ledgerView, setLedgerView] = useState<LedgerView>({
    search: "",
    kind: undefined,
    page: 1,
    anchor: undefined,
    revision: 0,
  });
  const [layout, setLayout] = useState<"grid" | "table">("grid");
  const [picked, setPicked] = useState<ReadonlyMap<string, Product>>(new Map());
  const [orderPrefill, setOrderPrefill] = useState<Product[] | null>(null);
  const togglePicked = (product: Product) =>
    setPicked((current) => {
      const next = new Map(current);
      if (!next.delete(product.id)) next.set(product.id, product);
      return next;
    });
  const togglePage = (page: Product[], select: boolean) =>
    setPicked((current) => {
      const next = new Map(current);
      for (const product of page) {
        if (select) next.set(product.id, product);
        else next.delete(product.id);
      }
      return next;
    });
  const [selected, setSelected] = useState<Product | "new" | null>(null);
  const selectedProduct = selected === "new" ? null : selected;
  const selectedId = selectedProduct?.id;
  const currentProduct = useQuery({
    queryKey: [
      "inventory",
      "product",
      selectedId,
      selectedProduct?.inventoryGeneration,
      selectedProduct?.version,
      readCosts,
    ],
    queryFn: () => api().inventory.get(selectedId ?? ""),
    enabled: readInventory && Boolean(selectedId),
    initialData: selectedProduct ?? undefined,
  });
  const trigger = useRef<HTMLButtonElement | null>(null);
  const viewedProduct = !writeInventory ? (currentProduct.data ?? selectedProduct) : null;
  const showDetail = Boolean(viewedProduct || (writeInventory && selected));
  const open = useMutation({
    mutationFn: (id: string) => api().inventory.get(id),
  });
  function openProduct(id: string, button: HTMLButtonElement) {
    open.mutate(id, {
      onSuccess: (product) => {
        if (!writeInventory) trigger.current = button;
        setSelected(product);
      },
    });
  }
  // A link to one product (the global search) opens it once, then leaves a plain list URL behind.
  const linkedProduct = activeNavigation.product;
  const openLinked = open.mutate;
  // Only a new link should reopen; the navigation object changes identity on every render.
  // run once per linked product
  useEffect(() => {
    if (!linkedProduct || !readInventory) return;
    openLinked(linkedProduct, { onSuccess: (product) => setSelected(product) });
    const { product: _opened, ...rest } = activeNavigation;
    if (onNavigation) onNavigation(rest, true);
    else setLocalNavigation(rest);
  }, [linkedProduct, readInventory]);
  useEffect(() => {
    if (showDetail) return;
    trigger.current?.focus();
    trigger.current = null;
  }, [showDetail]);
  const entries = classifications.data?.entries ?? [];
  const roots = entries.filter((entry) => !entry.parentId);
  const rootNames = new Map(roots.map((entry) => [entry.id, entry.name]));
  const subcategories = entries.filter(
    (entry) => entry.parentId && (!category || category === `id:${entry.parentId}`),
  );
  const classificationOptions = (kind: "category" | "brand", labels: string[]) => [
    ...roots
      .filter((entry) => entry.kind === kind)
      .map((entry) => ({ value: `id:${entry.id}`, label: entry.name })),
    ...labels
      .filter(
        (label) =>
          !roots.some(
            (entry) =>
              entry.kind === kind && entry.name.toLowerCase() === label.trim().toLowerCase(),
          ),
      )
      .map((label) => ({ value: `text:${label}`, label })),
  ];
  const filters = {
    search: term,
    active,
    lowStock,
    categoryId: category.startsWith("id:") ? category.slice(3) : undefined,
    brandId: brand.startsWith("id:") ? brand.slice(3) : undefined,
    category: category.startsWith("text:") ? category.slice(5) : undefined,
    brand: brand.startsWith("text:") ? brand.slice(5) : undefined,
    subcategoryId: subcategory || undefined,
    resellable: resellable ? resellable === "true" : undefined,
  };
  const catalog = { ...filters, sort, page, pageSize };
  const products = useQuery({
    queryKey: ["inventory", catalog, readCosts],
    queryFn: () => api().inventory.list(catalog),
    placeholderData: keepPreviousData,
    enabled: readInventory && !showDetail && catalogueVisible,
  });
  const report = useQuery({
    queryKey: ["inventory", "report", filters, readCosts],
    queryFn: () => api().inventory.report(filters),
    enabled: readInventory && !showDetail && catalogueVisible,
  });
  const pagination = products.data?.pagination;
  const totalPages = pagination ? Math.max(1, Math.ceil(pagination.total / pageSize)) : 1;
  const shipments = useChainShipments(readInventory);
  const inChain = Boolean(shipments.data?.centres.length || shipments.data?.shipments.length);
  if (!readInventory) return null;
  if (
    selectedId &&
    currentProduct.error instanceof ApiError &&
    [401, 403, 404].includes(currentProduct.error.status)
  )
    return (
      <div className="space-y-4">
        <Button variant="ghost" onClick={() => setSelected(null)}>
          {t("inventory.back")}
        </Button>
        <ErrorState error={currentProduct.error} />
      </div>
    );
  if (selected && writeInventory)
    return (
      <div className="space-y-4">
        <Button variant="ghost" onClick={() => setSelected(null)}>
          {t("inventory.back")}
        </Button>
        <ProductEditor
          key={
            selected === "new"
              ? "new"
              : `${selected.id}-${selected.inventoryGeneration}-${selected.version}`
          }
          product={selected === "new" ? null : selected}
          latest={currentProduct.data}
          userId={userId}
          onSell={onSell}
          onSaved={(product) =>
            setSelected((current) => (current === selected ? product : current))
          }
        />
      </div>
    );
  const catalogView = (
    <section
      hidden={Boolean(viewedProduct)}
      aria-label={t("inventory.title")}
      className="space-y-5"
    >
      <div className="flex flex-wrap justify-between gap-3">
        <div>
          <h2 className="text-heading">{t("inventory.title")}</h2>
          <p className="text-muted">{t("inventory.lead")}</p>
        </div>
        {writeInventory && catalogueVisible && (
          <Button disabled={open.isPending} onClick={() => setSelected("new")}>
            {t("inventory.new")}
          </Button>
        )}
      </div>
      {(() => {
        const visibleTab = (value: InventoryTab) =>
          ((value !== "suppliers" && value !== "count") || writeInventory) &&
          (value !== "shipments" || inChain || currentSection === "shipments");
        const navigateTo = (value: InventoryTab) => {
          go({ inventoryTab: value });
          setInventoryEditor(false);
          open.reset();
          setPage(1);
          setStockFilter(undefined);
        };
        const locked = open.isPending || (inventoryEditor && writeInventory);
        const activeGroup = inventoryGroupOf(currentSection);
        const groups = inventoryGroups
          .map((group) => ({ ...group, visible: group.tabs.filter(visibleTab) }))
          .filter((group) => group.visible.length > 0);
        const subTabs = groups.find((group) => group.id === activeGroup)?.visible ?? [];
        return (
          <>
            <nav className="commerce-section-nav" aria-label={t("inventory.title")}>
              {groups.map((group) => (
                <button
                  type="button"
                  key={group.id}
                  aria-pressed={activeGroup === group.id}
                  disabled={locked}
                  onClick={() => {
                    const first = group.visible[0];
                    if (first) navigateTo(first);
                  }}
                >
                  {t(`inventory.group.${group.id}`)}
                </button>
              ))}
            </nav>
            {subTabs.length > 1 && (
              <nav className="inventory-subnav" aria-label={t(`inventory.group.${activeGroup}`)}>
                {subTabs.map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={currentSection === value}
                    disabled={locked}
                    onClick={() => navigateTo(value)}
                  >
                    {t(inventoryTabLabel(value))}
                  </button>
                ))}
              </nav>
            )}
          </>
        );
      })()}
      {open.isError && <ErrorState error={open.error} />}
      {currentSection === "receipts" ? (
        <InventoryReceipts
          canWrite={writeInventory}
          readCosts={readCosts}
          userId={userId}
          picked={receiptId}
          onPick={(id) => go({ ...activeNavigation, receipt: id ?? undefined })}
          onOrder={(order) => go({ inventoryTab: "orders", order })}
          onEditingChange={setInventoryEditor}
          page={activeNavigation.inventoryPage ?? 1}
          onPageChange={(inventoryPage) => go({ ...activeNavigation, inventoryPage })}
        />
      ) : currentSection === "orders" ? (
        <InventoryOrders
          canWrite={writeInventory}
          userId={userId}
          navigation={activeNavigation}
          onNavigation={go}
          onEditingChange={setInventoryEditor}
          prefill={orderPrefill}
          onPrefillUsed={() => setOrderPrefill(null)}
        />
      ) : currentSection === "warehouses" ? (
        <Suspense fallback={<Skeleton className="h-40" />}>
          <InventoryWarehouses
            canWrite={writeInventory}
            userId={userId}
            navigation={activeNavigation}
            onNavigation={go}
            onEditingChange={setInventoryEditor}
          />
        </Suspense>
      ) : currentSection === "count" && writeInventory ? (
        <InventoryCount readCosts={readCosts} onEditingChange={setInventoryEditor} />
      ) : currentSection === "expiry" ? (
        <InventoryExpiry canWrite={writeInventory} />
      ) : currentSection === "shipments" ? (
        <InventoryShipments canWrite={writeInventory} onEditingChange={setInventoryEditor} />
      ) : currentSection === "usage" ? (
        <InventoryUsage canWrite={writeInventory} onEditingChange={setInventoryEditor} />
      ) : currentSection === "classifications" ? (
        <InventoryClassifications canWrite={writeInventory} onEditingChange={setInventoryEditor} />
      ) : currentSection === "suppliers" && writeInventory ? (
        <InventorySuppliers
          onEditingChange={setInventoryEditor}
          navigation={activeNavigation}
          onNavigation={go}
        />
      ) : currentSection === "movements" ? (
        <StockLedger
          onOpen={openProduct}
          onReceipt={(id) => go({ inventoryTab: "receipts", receipt: id })}
          onTransfer={(id) => go({ inventoryTab: "warehouses", transfer: id })}
          canManage={writeInventory}
          opening={open.isPending}
          view={ledgerView}
          setView={setLedgerView}
        />
      ) : (
        <>
          <div
            id={filtersId}
            className="inventory-filter-row flex flex-wrap items-end gap-3"
            data-open={filtersOpen || undefined}
          >
            <div className="inventory-filter-keep min-w-0 flex-1 sm:flex-none">
              <TextField
                label={t("inventory.search")}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <Button
              variant="secondary"
              className="inventory-filter-keep sm:hidden"
              aria-expanded={filtersOpen}
              aria-controls={filtersId}
              onClick={() => setFiltersOpen((open) => !open)}
            >
              {activeFilterCount
                ? t("inventory.filters.count", { count: activeFilterCount })
                : t("inventory.filters.toggle")}
            </Button>
            <SelectField
              label={t("pos.category")}
              value={category}
              options={[
                { value: "", label: t("pos.allCategories") },
                ...classificationOptions("category", facets.data?.categories ?? []),
              ]}
              onChange={(value) => {
                setCategory(value);
                setSubcategory("");
                setPage(1);
              }}
            />
            {subcategories.length > 0 && (
              <SelectField
                name="subcategoryId"
                label={t("inventory.classification.subcategory")}
                value={subcategory}
                options={[
                  { value: "", label: t("inventory.classification.allSubcategories") },
                  ...subcategories.map((entry) => ({
                    value: entry.id,
                    label: `${rootNames.get(entry.parentId ?? "") ?? ""} / ${entry.name}`,
                  })),
                ]}
                onChange={(value) => {
                  setSubcategory(value);
                  setPage(1);
                }}
              />
            )}
            <SelectField
              label={t("pos.brand")}
              value={brand}
              options={[
                { value: "", label: t("pos.allBrands") },
                ...classificationOptions("brand", facets.data?.brands ?? []),
              ]}
              onChange={(value) => {
                setBrand(value);
                setPage(1);
              }}
            />
            <SelectField
              label={t("pos.salesFilter")}
              value={resellable}
              options={[
                { value: "", label: t("pos.allProducts") },
                { value: "true", label: t("pos.retail") },
                { value: "false", label: t("pos.internalUse") },
              ]}
              onChange={(value) => {
                setResellable(value);
                setPage(1);
              }}
            />
            <SelectField
              label={t("inventory.filter")}
              value={active}
              options={[
                { value: "active", label: t("inventory.active") },
                { value: "inactive", label: t("inventory.inactive") },
                { value: "all", label: t("inventory.all") },
              ]}
              onChange={(value) => {
                setActive(value as typeof active);
                setPage(1);
              }}
            />
            <label className="flex min-h-11 items-center gap-2">
              <Checkbox
                checked={lowStock}
                onChange={(e) => {
                  setStockFilter({ section: currentSection, lowOnly: e.target.checked });
                  setPage(1);
                }}
              />
              {t("inventory.onlyLow")}
            </label>
            {activeFilterCount > 0 && (
              <Button
                variant="secondary"
                className="inventory-filter-keep"
                onClick={() => {
                  setCategory("");
                  setSubcategory("");
                  setBrand("");
                  setResellable("");
                  setActive("active");
                  setStockFilter(undefined);
                  setPage(1);
                }}
              >
                {t("inventory.filters.clear")}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-line bg-surface p-4">
            <div className="min-w-0">
              <h3 className="font-semibold">{t("inventory.report.title")}</h3>
              {report.isPending ? (
                <p role="status" className="mt-1 text-sm text-muted">
                  {t("admin.loading")}
                </p>
              ) : report.isError ? (
                <ErrorState error={report.error} onRetry={() => void report.refetch()} />
              ) : (
                <>
                  <button
                    type="button"
                    className="mt-1 flex min-h-11 w-full items-center text-left text-sm text-muted underline-offset-2 hover:underline sm:hidden"
                    aria-expanded={kpisOpen}
                    aria-controls={kpisId}
                    onClick={() => setKpisOpen((open) => !open)}
                  >
                    {t("inventory.report.oneLine", {
                      products: t("inventory.report.oneLine.products", {
                        count: report.data.products,
                        value: report.data.products.toLocaleString(locale),
                      }),
                      available: t("inventory.report.oneLine.available", {
                        count: report.data.onHand - report.data.reserved,
                        value: (report.data.onHand - report.data.reserved).toLocaleString(locale),
                      }),
                      low: t("inventory.report.oneLine.low", {
                        count: report.data.lowStockProducts,
                        value: report.data.lowStockProducts.toLocaleString(locale),
                      }),
                    })}
                  </button>
                  <dl
                    id={kpisId}
                    data-open={kpisOpen || undefined}
                    className="inventory-kpis mt-3 flex flex-wrap gap-x-6 gap-y-3 text-sm"
                  >
                    {[
                      { label: t("inventory.report.products"), value: report.data.products },
                      { label: t("inventory.report.onHand"), value: report.data.onHand },
                      { label: t("inventory.report.reserved"), value: report.data.reserved },
                      {
                        label: t("inventory.report.available"),
                        value: report.data.onHand - report.data.reserved,
                      },
                      { label: t("inventory.report.low"), value: report.data.lowStockProducts },
                    ].map(({ label, value }) => (
                      <div key={label}>
                        <dt className="text-muted">{label}</dt>
                        <dd className="font-semibold tabular-nums">
                          {value.toLocaleString(locale)}
                        </dd>
                      </div>
                    ))}
                    {readCosts && report.data.valuation && (
                      <div>
                        <dt className="text-muted">{t("inventory.report.knownValue")}</dt>
                        <dd className="font-semibold tabular-nums">
                          {stockValue(report.data.valuation.knownCostCents, locale)}
                        </dd>
                      </div>
                    )}
                  </dl>
                  {readCosts && !!report.data.valuation?.productsMissingCost && (
                    <p className="mt-3 text-sm text-muted">
                      {t("inventory.report.missingCost", {
                        count: report.data.valuation.productsMissingCost,
                      })}
                    </p>
                  )}
                </>
              )}
            </div>
            <a
              className={buttonClasses({ variant: "secondary" })}
              href={inventoryExportHref({ ...filters, sort })}
              download
            >
              {t("inventory.report.export")}
            </a>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <SelectField
              label={t("inventory.sort")}
              value={sort}
              options={productSortSchema.options.map((value) => ({
                value,
                label: t(`inventory.sort.${value}`),
              }))}
              onChange={(value) => {
                setSort(productSortSchema.parse(value));
                setPage(1);
              }}
            />
            <SelectField
              label={t("inventory.pageSize")}
              value={String(pageSize)}
              options={[20, 50, 100].map((value) => ({
                value: String(value),
                label: String(value),
              }))}
              onChange={(value) => {
                setPageSize(Number(value));
                setPage(1);
              }}
            />
            <fieldset className="flex items-end gap-1">
              <legend className="sr-only">{t("inventory.view.label")}</legend>
              {(["grid", "table"] as const).map((value) => (
                <Button
                  key={value}
                  variant={layout === value ? "primary" : "secondary"}
                  size="sm"
                  aria-pressed={layout === value}
                  onClick={() => setLayout(value)}
                >
                  {t(value === "grid" ? "inventory.view.grid" : "inventory.view.table")}
                </Button>
              ))}
            </fieldset>
          </div>
          {writeInventory && layout === "table" && (
            <ProductBulkActions
              selected={picked}
              categories={roots
                .filter((entry) => entry.kind === "category" && entry.active)
                .map((entry) => ({ id: entry.id, name: entry.name }))}
              onClear={() => setPicked(new Map())}
              onOrder={(products) => {
                setOrderPrefill(products);
                setPicked(new Map());
                go({ inventoryTab: "orders" });
                setPage(1);
              }}
            />
          )}
          <p role="status" className="sr-only">
            {pagination &&
              !products.isPlaceholderData &&
              t("inventory.resultOrder", {
                order: t(`inventory.sort.${sort}`),
                count: pagination.total.toLocaleString(locale),
              })}
          </p>
          <div aria-busy={products.isFetching}>
            {products.isPending ? (
              <Skeleton className="h-48" />
            ) : products.isError ? (
              <ErrorState error={products.error} onRetry={() => void products.refetch()} />
            ) : products.data.products.length === 0 ? (
              <EmptyState title={t("inventory.empty")} description={t("inventory.emptyHelp")} />
            ) : layout === "table" ? (
              <ProductTable
                products={products.data.products}
                selected={picked}
                onToggle={togglePicked}
                onToggleAll={togglePage}
                canSelect={writeInventory}
                opening={open.isPending}
                manageLabel={t(writeInventory ? "inventory.manage" : "inventory.view")}
                onOpen={openProduct}
                userId={userId}
                onAdjusted={
                  writeInventory
                    ? () => void queries.invalidateQueries({ queryKey: ["inventory"] })
                    : undefined
                }
              />
            ) : (
              <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {products.data.products.map((p) => (
                  <li key={p.id} className="space-y-3 rounded-xl border border-line bg-surface p-4">
                    <div className="flex items-center gap-3">
                      <ProductPhoto product={p} compact />
                      <h3 className="min-w-0 break-words font-semibold">{p.name}</h3>
                    </div>
                    <p className="text-sm text-muted">
                      {[p.brand, p.category].filter(Boolean).join(" · ")}
                    </p>
                    <p className="text-sm text-muted" title={p.sku}>
                      {shortSku(p.sku)}
                    </p>
                    {p.resellable === false && (
                      <p className="text-sm text-muted">{t("pos.internalUse")}</p>
                    )}
                    <p>{formatMoney(p.priceCents, "EUR", locale)}</p>
                    <div className="text-sm">
                      <p>{t("inventory.onHand", { count: p.stockOnHand })}</p>
                      <p>{t("inventory.available", { count: p.available })}</p>
                      <p>{t("inventory.reserved", { count: p.stockReserved })}</p>
                    </div>
                    {p.lowStock && (
                      <p className="font-medium text-danger-fg">
                        {t("inventory.low")} ·{" "}
                        {t("inventory.reorder", { count: reorderQuantity(p) })}
                      </p>
                    )}
                    <div className="flex gap-2">
                      <Button
                        variant="secondary"
                        className="flex-1"
                        disabled={open.isPending}
                        aria-label={
                          writeInventory ? undefined : t("inventory.viewNamed", { name: p.name })
                        }
                        onClick={(event) => openProduct(p.id, event.currentTarget)}
                      >
                        {t(writeInventory ? "inventory.manage" : "inventory.view")}
                      </Button>
                      {writeInventory && (
                        <QuickStockAdjust
                          product={p}
                          userId={userId}
                          onSaved={() =>
                            void queries.invalidateQueries({ queryKey: ["inventory"] })
                          }
                        />
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {products.data && (
            <div className="flex flex-wrap gap-3">
              <Button
                variant="secondary"
                disabled={page === 1 || products.isPlaceholderData}
                onClick={() => setPage(page - 1)}
              >
                {t("inventory.previous")}
              </Button>
              <span className="self-center text-sm text-muted tabular-nums">
                {t("inventory.page", { page, pages: totalPages })}
              </span>
              <Button
                variant="secondary"
                disabled={products.isPlaceholderData || page >= totalPages}
                onClick={() => setPage(page + 1)}
              >
                {t("inventory.next")}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
  return (
    <>
      {viewedProduct && (
        <ProductOverview
          product={viewedProduct}
          readCosts={readCosts}
          onSell={onSell}
          onBack={() => setSelected(null)}
        />
      )}
      {catalogView}
    </>
  );
}

function ProductOverview({
  product,
  readCosts,
  onSell,
  onBack,
}: {
  product: Product;
  readCosts: boolean;
  onSell?: (product: Product) => void;
  onBack: () => void;
}) {
  const { t, locale } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const number = (value: number) => value.toLocaleString(locale);
  const details = [
    { label: t("inventory.sku"), value: product.sku },
    { label: t("inventory.barcode"), value: product.barcode },
    { label: t("pos.category"), value: product.category },
    { label: t("pos.brand"), value: product.brand },
    { label: t("inventory.location"), value: product.storageLocation },
    { label: t("inventory.unit"), value: unitName(t, product.unitLabel) },
    {
      label: t("inventory.packageContent"),
      value: product.packageContent
        ? `${number(Number(product.packageContent.quantity))} ${product.packageContent.unit}`
        : null,
    },
    { label: t("inventory.report.onHand"), value: number(product.stockOnHand) },
    { label: t("inventory.report.reserved"), value: number(product.stockReserved) },
    { label: t("inventory.report.available"), value: number(product.available) },
    {
      label: t("inventory.price"),
      value:
        product.resellable === false
          ? null
          : formatMoney(product.priceCents, product.currency, locale),
    },
    {
      label: t("inventory.cost"),
      value:
        readCosts && product.costCents != null
          ? formatMoney(product.costCents, product.currency, locale)
          : null,
    },
    {
      label: t("inventory.filter"),
      value: t(product.active ? "inventory.active" : "inventory.inactive"),
    },
  ];
  return (
    <section className="space-y-5">
      <Button variant="ghost" onClick={onBack}>
        {t("inventory.back")}
      </Button>
      <div className="space-y-4 rounded-xl border border-line bg-surface p-4">
        <h2 ref={heading} tabIndex={-1} className="text-heading break-words">
          {product.name}
        </h2>
        <ProductPhoto product={product} />
        {product.description && <p className="break-words text-muted">{product.description}</p>}
        {product.resellable === false && (
          <p className="text-sm text-muted">{t("pos.internalUse")}</p>
        )}
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          {details
            .filter(({ value }) => value != null && value !== "")
            .map(({ label, value }) => (
              <div key={label} className="min-w-0">
                <dt className="text-sm text-muted">{label}</dt>
                <dd className="break-words font-medium tabular-nums">{value}</dd>
              </div>
            ))}
        </dl>
        {onSell && <SellProductButton product={product} onSell={onSell} />}
      </div>
      <ProductCosting product={product} />
      <StockHistory key={product.id} product={product} />
      <ProductChangeHistory productId={product.id} />
    </section>
  );
}

type FieldErrors = Partial<Record<string, Parameters<ReturnType<typeof useI18n>["t"]>[0]>>;

/** Read first: stock, price, margin and value, with the actions reception needs most. */
function ProductSummary({
  product,
  onSell,
  onAdjust,
  onEdit,
}: {
  product: Product;
  onSell?: (product: Product) => void;
  onAdjust: () => void;
  onEdit: () => void;
}) {
  const { t, locale } = useI18n();
  const money = (cents: number) => formatMoney(cents, product.currency, locale);
  const net = Math.round((product.priceCents * 10000) / (10000 + product.taxBasisPoints));
  const margin =
    product.costCents != null && net > 0
      ? Math.round(((net - product.costCents) / net) * 100)
      : null;
  const level = stockLevel(product);
  const facts = [
    {
      label: t("inventory.report.available"),
      value: (
        <span className="inline-flex items-center gap-2">
          <StockDot level={level} />
          {product.available.toLocaleString(locale)} {unitName(t, product.unitLabel)}
        </span>
      ),
    },
    ...(product.resellable === false
      ? []
      : [{ label: t("inventory.price"), value: money(product.priceCents) }]),
    ...(margin !== null ? [{ label: t("inventory.summary.margin"), value: `${margin} %` }] : []),
    ...(product.costCents != null
      ? [
          {
            label: t("inventory.summary.value"),
            value: money(product.costCents * Math.max(0, product.stockOnHand)),
          },
        ]
      : []),
  ];
  return (
    <section
      aria-label={t("inventory.summary.title")}
      className="space-y-4 rounded-xl border border-line bg-surface p-4"
    >
      <div className="flex items-start gap-4">
        <ProductPhoto product={product} compact />
        <div className="min-w-0 flex-1">
          <h2 className="text-heading break-words">{product.name}</h2>
          <p className="text-sm text-muted">
            {[product.brand, product.category].filter(Boolean).join(" · ") || product.sku}
          </p>
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {facts.map((fact) => (
          <div key={fact.label} className="rounded-lg bg-sunken p-3">
            <dt className="text-sm text-muted">{fact.label}</dt>
            <dd className="font-semibold tabular-nums">{fact.value}</dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-wrap items-start gap-2">
        <Button variant="secondary" onClick={onAdjust}>
          {t("inventory.summary.adjust")}
        </Button>
        {onSell && <SellProductButton product={product} onSell={onSell} />}
        <Button variant="ghost" onClick={onEdit}>
          {t("inventory.summary.edit")}
        </Button>
      </div>
    </section>
  );
}

const packageFields = {
  packageQuantity: {
    inputMode: "decimal",
    hint: "inventory.packageQuantityHint",
    error: "inventory.packageQuantityError",
  },
  packageUnit: {
    inputMode: "text",
    hint: "inventory.packageUnitHint",
    error: "inventory.packageUnitError",
  },
} as const;

function ProductEditor({
  product,
  latest,
  userId,
  onSell,
  onSaved,
}: {
  product: Product | null;
  latest?: Product;
  userId?: string;
  onSell?: (product: Product) => void;
  onSaved: (product: Product) => void;
}) {
  const { t, locale } = useI18n();
  const queries = useQueryClient();
  const online = useOnline();
  const [values, setValues] = useState({
    name: product?.name ?? "",
    sku: product?.sku ?? "",
    barcode: product?.barcode ?? "",
    category: product?.category ?? "",
    brand: product?.brand ?? "",
    description: product?.description ?? "",
    target: product?.targetStock == null ? "" : String(product.targetStock),
    price: product ? centsInput(product.priceCents, locale) : "",
    cost: product?.costCents == null ? "" : centsInput(product.costCents, locale),
    // A new product left without a rate takes the salon's default product VAT.
    tax: product
      ? (product.taxBasisPoints / 100).toLocaleString(locale, { useGrouping: false })
      : "",
    unit: unitName(t, product?.unitLabel ?? "unit"),
    packageQuantity: product?.packageContent
      ? Number(product.packageContent.quantity).toLocaleString(locale, { useGrouping: false })
      : "",
    packageUnit: product?.packageContent?.unit ?? "",
    location: product?.storageLocation ?? "",
    threshold: String(product?.lowStockThreshold ?? 0),
    opening: "0",
  });
  const [netPrice, setNetPrice] = useState(
    product
      ? centsInput(
          Math.round((product.priceCents * 10000) / (10000 + product.taxBasisPoints)),
          locale,
        )
      : "",
  );
  const [resellable, setResellable] = useState(product?.resellable ?? true);
  /** E1–E6 for an exempt 0 % rate; empty reports it as not subject (N1). */
  const [exemption, setExemption] = useState<string>(product?.taxExemption ?? "");
  const exemptable = inputCents(values.tax) === 0 && values.tax.trim() !== "";
  const catalogue = useInventoryClassifications();
  const [catalogueMode, setCatalogueMode] = useState(
    Boolean(product?.classification?.subcategoryId),
  );
  const [assignment, setAssignment] = useState<InventoryClassificationAssignment>(
    product?.classification ?? { categoryId: null, subcategoryId: null, brandId: null },
  );
  const [dirty, setDirty] = useState(false);
  const catalogDirty = useRef(false);
  const markCatalogDirty = () => {
    catalogDirty.current = true;
    setDirty(true);
  };
  const [stockProduct, setStockProduct] = useState(product);
  const [packageError, setPackageError] = useState<"packageQuantity" | "packageUnit">();
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const formRef = useRef<HTMLFormElement>(null);
  const focusField = (field: string) => {
    const input = formRef.current?.elements.namedItem(field);
    if (input instanceof HTMLElement) {
      input.closest("details")?.setAttribute("open", "");
      input.focus();
    }
  };
  /** Field-level checks, so a mistake is marked where it is instead of one generic error. */
  const validate = (): FieldErrors => {
    const found: FieldErrors = {};
    const whole = (value: string, optional = false) => {
      if (optional && !value.trim()) return true;
      const number = Number(value);
      return value.trim() !== "" && Number.isInteger(number) && number >= 0 && number <= 999999999;
    };
    if (!values.name.trim()) found.name = "inventory.fieldError.name";
    if (inputCents(values.price) === null) found.price = "inventory.fieldError.price";
    if (values.cost.trim() && inputCents(values.cost) === null)
      found.cost = "inventory.fieldError.price";
    if (product || values.tax.trim()) {
      const tax = inputCents(values.tax);
      if (tax === null || tax > 10000) found.tax = "inventory.fieldError.tax";
    }
    if (!values.unit.trim()) found.unit = "inventory.fieldError.unit";
    if (!whole(values.threshold)) found.threshold = "inventory.fieldError.whole";
    if (!product && !whole(values.opening)) found.opening = "inventory.fieldError.whole";
    if (!whole(values.target, true)) found.target = "inventory.fieldError.whole";
    return found;
  };

  const [key, setKey] = useState(() => crypto.randomUUID());
  const changed = async (p: Product) => {
    await queries.invalidateQueries({ queryKey: ["inventory"] });
    onSaved(p);
  };
  const stockChanged = async (p: Product) => {
    setStockProduct(p);
    await queries.invalidateQueries({ queryKey: ["inventory"] });
    if (!catalogDirty.current) onSaved(p);
  };
  const save = useMutation({
    mutationFn: (packageContent: PackageContent | null) => {
      const priceCents = inputCents(values.price);
      const costCents = values.cost.trim() ? inputCents(values.cost) : null;
      const taxBasisPoints = product || values.tax.trim() ? inputCents(values.tax) : undefined;
      const lowStockThreshold = Number(values.threshold);
      const openingStock = Number(values.opening);
      const targetStock = values.target.trim() ? Number(values.target) : null;
      if (
        (targetStock !== null &&
          (!Number.isInteger(targetStock) || targetStock < 0 || targetStock > 999999999)) ||
        priceCents === null ||
        (values.cost.trim() && costCents === null) ||
        taxBasisPoints === null ||
        (taxBasisPoints ?? 0) > 10000 ||
        !Number.isInteger(lowStockThreshold) ||
        lowStockThreshold < 0 ||
        !Number.isInteger(openingStock) ||
        openingStock < 0
      )
        throw new Error("Invalid product values");
      const input = {
        name: values.name.trim(),
        ...(values.sku.trim() ? { sku: values.sku.trim() } : {}),
        ...(catalogueMode
          ? {
              classification: Object.fromEntries(
                Object.entries(assignment).filter(
                  ([field, value]) =>
                    value !== (product?.classification?.[field as keyof typeof assignment] ?? null),
                ),
              ),
            }
          : { category: values.category.trim() || null, brand: values.brand.trim() || null }),
        description: values.description.trim() || null,
        targetStock,
        resellable,
        barcode: values.barcode.trim() || null,
        priceCents,
        costCents,
        ...(taxBasisPoints === undefined ? {} : { taxBasisPoints }),
        ...(exemption || product?.taxExemption
          ? {
              taxExemption:
                exemptable && exemption ? (exemption as (typeof TAX_EXEMPTIONS)[number]) : null,
            }
          : {}),
        unitLabel: values.unit.trim() === t("inventory.unitDefault") ? "unit" : values.unit.trim(),
        ...(packageContent || product?.packageContent ? { packageContent } : {}),
        storageLocation: values.location.trim() || null,
        lowStockThreshold,
      };
      return product
        ? api().inventory.update(product.id, { ...input, version: product.version })
        : api().inventory.create({ ...input, openingStock, idempotencyKey: key });
    },
    onSuccess: changed,
  });
  const archive = useMutation({
    mutationFn: () => {
      if (!product) throw new Error("Missing product");
      return api().inventory.update(product.id, {
        active: !product.active,
        version: product.version,
      });
    },
    onSuccess: changed,
  });
  const newerProduct =
    product &&
    latest &&
    (latest.inventoryGeneration !== product.inventoryGeneration || latest.version > product.version)
      ? latest
      : null;
  const saving = save.isPending || archive.isPending;
  const serverSkuTaken =
    save.isError &&
    save.error instanceof ApiError &&
    save.error.code === "invalid_state" &&
    /SKU|barcode/i.test(save.error.message);
  const errorFor = (field: keyof typeof values) =>
    fieldErrors[field]
      ? t(fieldErrors[field])
      : serverSkuTaken && (field === "sku" || field === "barcode")
        ? t("inventory.fieldError.skuTaken")
        : undefined;
  const errorCount = Object.keys(fieldErrors).length;
  const fields = [
    ["name", "inventory.name"],
    ["sku", product ? "inventory.sku" : "pos.skuOptional"],
    ["barcode", "inventory.barcode"],
    ["category", "pos.category"],
    ["brand", "pos.brand"],
    ["target", "pos.targetStock"],
    ["price", "inventory.price"],
    ["cost", "inventory.cost"],
    ["tax", "inventory.tax"],
    ["unit", "inventory.unit"],
    ["packageQuantity", "inventory.packageQuantity"],
    ["packageUnit", "inventory.packageUnit"],
    ["location", "inventory.location"],
    ["threshold", "inventory.threshold"],
    ...(!product ? [["opening", "inventory.opening"]] : []),
  ] as [keyof typeof values, Parameters<typeof t>[0]][];
  const sections: {
    id: string;
    title: Parameters<typeof t>[0];
    fields: (keyof typeof values)[];
  }[] = [
    {
      id: "basic",
      title: "inventory.section.basic",
      fields: ["name", "sku", "barcode", "category", "brand"],
    },
    { id: "prices", title: "inventory.section.prices", fields: ["price", "tax", "cost"] },
    {
      id: "stock",
      title: "inventory.section.stock",
      fields: ["unit", "threshold", "target", "opening", "location"],
    },
    {
      id: "advanced",
      title: "inventory.section.advanced",
      fields: ["packageQuantity", "packageUnit"],
    },
  ];
  const renderField = ([field, label]: [keyof typeof values, Parameters<typeof t>[0]]) => {
    if (catalogueMode && (field === "category" || field === "brand")) return null;
    const packField =
      field === "packageQuantity" || field === "packageUnit" ? packageFields[field] : undefined;
    return (
      <TextField
        key={field}
        label={t(label)}
        name={field}
        value={values[field]}
        hint={
          packField
            ? t(packField.hint)
            : field === "tax" && !product
              ? t("inventory.tax.defaultHint")
              : undefined
        }
        error={packField && field === packageError ? t(packField.error) : errorFor(field)}
        inputMode={
          packField?.inputMode ??
          (["price", "cost", "tax"].includes(field)
            ? "decimal"
            : ["threshold", "opening", "target"].includes(field)
              ? "numeric"
              : "text")
        }
        onChange={(e) => {
          markCatalogDirty();
          if (packField) setPackageError(undefined);
          if (fieldErrors[field]) setFieldErrors(({ [field]: _fixed, ...rest }) => rest);
          const next = { ...values, [field]: e.target.value };
          if (field === "price" || field === "tax") {
            const gross = inputCents(next.price);
            const tax = inputCents(next.tax);
            setNetPrice(
              gross === null || tax === null
                ? ""
                : centsInput(Math.round((gross * 10000) / (10000 + tax)), locale),
            );
          }
          setValues(next);
          setKey(crypto.randomUUID());
          save.reset();
        }}
      />
    );
  };
  const sectionHasError = (names: (keyof typeof values)[]) =>
    names.some((name) => fieldErrors[name] || (packageError && name === packageError));
  return (
    <div className="space-y-6">
      <UnsavedGuard dirty={dirty} />
      {product && stockProduct && (
        <ProductSummary
          product={stockProduct}
          onSell={onSell}
          onAdjust={() => {
            const target = document.getElementById(`stock-adjust-${product.id}`);
            target?.scrollIntoView({ behavior: "smooth", block: "start" });
            target?.querySelector<HTMLElement>("input, select, button")?.focus();
          }}
          onEdit={() => focusField("name")}
        />
      )}
      {newerProduct && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-muted">
            {t("inventory.detailChanged")}
          </p>
          <Button
            type="button"
            variant="secondary"
            disabled={saving}
            onClick={() => onSaved(newerProduct)}
          >
            {t("inventory.discardAndReload")}
          </Button>
        </div>
      )}
      <form
        ref={formRef}
        noValidate
        className="grid gap-4 rounded-xl border border-line bg-surface p-4 sm:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (saving || newerProduct || !online) return;
          const found = validate();
          setFieldErrors(found);
          const first = fields.find(([field]) => found[field])?.[0];
          if (first) {
            focusField(first);
            return;
          }
          if (!values.packageQuantity.trim() && !values.packageUnit.trim()) {
            save.mutate(null);
            return;
          }
          const result = packageContentSchema.safeParse({
            quantity: values.packageQuantity,
            unit: values.packageUnit,
          });
          if (!result.success) {
            const field =
              result.error.issues[0]?.path[0] === "unit" ? "packageUnit" : "packageQuantity";
            setPackageError(field);
            focusField(field);
            return;
          }
          save.mutate(result.data);
        }}
      >
        <h3 className="font-semibold sm:col-span-2">
          {t(product ? "inventory.edit" : "inventory.new")}
        </h3>
        {errorCount > 0 && (
          <div
            role="alert"
            className="space-y-2 rounded-lg border border-danger-fg/40 bg-danger-soft p-3 text-danger-fg sm:col-span-2"
          >
            <p className="font-medium">
              {t("inventory.fieldError.summary", { count: errorCount })}
            </p>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {fields
                .filter(([field]) => fieldErrors[field])
                .map(([field, label]) => (
                  <li key={field}>
                    <button
                      type="button"
                      className="underline underline-offset-2"
                      onClick={() => focusField(field)}
                    >
                      {t(label)}: {t(fieldErrors[field] ?? "inventory.error")}
                    </button>
                  </li>
                ))}
            </ul>
          </div>
        )}
        {catalogue.data && (
          <div className="sm:col-span-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                markCatalogDirty();
                setCatalogueMode(!catalogueMode);
              }}
            >
              {t(
                catalogueMode
                  ? "inventory.classification.useLabels"
                  : "inventory.classification.useCatalogue",
              )}
            </Button>
          </div>
        )}
        {catalogueMode && catalogue.data && (
          <ProductClassificationFields
            entries={catalogue.data.entries}
            value={assignment}
            onChange={(value) => {
              markCatalogDirty();
              setAssignment(value);
            }}
          />
        )}
        {sections.map((section) => (
          <details
            key={section.id}
            className="product-form-section sm:col-span-2"
            open={
              section.id !== "advanced" ||
              Boolean(values.packageQuantity || values.packageUnit) ||
              sectionHasError(section.fields)
            }
          >
            <summary>{t(section.title)}</summary>
            <div className="grid gap-4 pt-3 sm:grid-cols-2">
              {fields.filter(([field]) => section.fields.includes(field)).map(renderField)}
            </div>
          </details>
        ))}
        <TextField
          label={t("pos.netPrice")}
          inputMode="decimal"
          value={netPrice}
          onChange={(e) => {
            setNetPrice(e.target.value);
            const net = inputCents(e.target.value);
            const tax = inputCents(values.tax);
            if (net !== null && tax !== null) {
              setValues({
                ...values,
                price: centsInput(Math.round((net * (10000 + tax)) / 10000), locale),
              });
              markCatalogDirty();
              setKey(crypto.randomUUID());
              save.reset();
            }
          }}
        />
        {exemptable && (
          <SelectField
            label={t("tax.exemption")}
            hint={t("tax.exemption.help")}
            value={exemption}
            onChange={(value) => {
              setExemption(value);
              markCatalogDirty();
              setKey(crypto.randomUUID());
              save.reset();
            }}
            options={[
              { value: "", label: t("tax.exemption.N1") },
              ...TAX_EXEMPTIONS.map((code) => ({
                value: code,
                label: t(`tax.exemption.${code}`),
              })),
            ]}
          />
        )}
        <TextAreaField
          label={t("pos.description")}
          maxLength={1000}
          value={values.description}
          onChange={(e) => {
            setValues({ ...values, description: e.target.value });
            markCatalogDirty();
            setKey(crypto.randomUUID());
            save.reset();
          }}
        />
        <label className="flex min-h-11 items-center gap-3">
          <Checkbox
            checked={resellable}
            onChange={(e) => {
              setResellable(e.target.checked);
              markCatalogDirty();
              setKey(crypto.randomUUID());
              save.reset();
            }}
          />
          {t("pos.resellable")}
        </label>
        <p className="text-sm text-muted sm:col-span-2">{t("inventory.optionalCost")}</p>
        {((save.isError && !serverSkuTaken) || archive.isError) && (
          <p role="alert" className="text-danger-fg sm:col-span-2">
            {t("inventory.error")}
          </p>
        )}
        <Button type="submit" disabled={!online || saving || Boolean(newerProduct)}>
          {t("inventory.save")}
        </Button>
        {product && (
          <Button
            variant="secondary"
            disabled={!online || saving || Boolean(newerProduct)}
            onClick={() => archive.mutate()}
          >
            {t(product.active ? "inventory.archive" : "inventory.restore")}
          </Button>
        )}
      </form>
      {product && stockProduct && (
        <>
          <ProductCosting product={stockProduct} />
          <ProductPhotoEditor product={product} />
          <div id={`stock-adjust-${product.id}`} className="scroll-mt-24">
            <StockAdjustment product={stockProduct} userId={userId} onSaved={stockChanged} />
          </div>
          <StockHistory product={stockProduct} />
          <ProductChangeHistory productId={product.id} />
        </>
      )}
    </div>
  );
}
function StockHistory({ product }: { product: Product }) {
  const { t, locale, timeZone } = useI18n();
  const [page, setPage] = useState(1);
  const history = useQuery({
    queryKey: [
      "inventory",
      product.id,
      "movements",
      product.inventoryGeneration,
      product.version,
      page,
    ],
    queryFn: () => api().inventory.movements(product.id, page),
  });
  return (
    <section className="space-y-3">
      <h3 className="text-heading">{t("inventory.history")}</h3>
      {history.isPending ? (
        <Skeleton className="h-20" />
      ) : history.isError ? (
        <ErrorState error={history.error} onRetry={() => void history.refetch()} />
      ) : product.inventoryGeneration !== history.data.inventoryGeneration ? (
        <p role="status" className="text-sm text-muted">
          {t("inventory.movementRefresh")}
        </p>
      ) : history.data.movements.length === 0 ? (
        <p className="text-sm text-muted">{t("pos.noMovements")}</p>
      ) : (
        <>
          <ul className="divide-y divide-line">
            {history.data.movements.map((move) => (
              <li key={move.id} className="flex flex-wrap justify-between gap-3 py-3">
                <div>
                  <p>
                    {move.transferId && <>{t("inventory.warehouse.transfer")} · </>}
                    <MovementReason movement={move} />
                  </p>
                  {move.warehouseName && <p className="text-muted text-sm">{move.warehouseName}</p>}
                  <p className="text-sm text-muted">
                    {new Intl.DateTimeFormat(locale, {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone,
                    }).format(new Date(move.createdAt))}
                  </p>
                </div>
                <span className="tabular-nums">
                  {move.quantityDelta > 0 ? "+" : ""}
                  {move.quantityDelta}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex gap-3">
            <Button variant="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
              {t("inventory.previous")}
            </Button>
            <Button
              variant="secondary"
              disabled={page * history.data.pagination.pageSize >= history.data.pagination.total}
              onClick={() => setPage(page + 1)}
            >
              {t("inventory.next")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

function StockLedger({
  onOpen,
  onReceipt,
  onTransfer,
  canManage,
  opening,
  view,
  setView,
}: {
  onOpen: (id: string, button: HTMLButtonElement) => void;
  onReceipt: (id: string) => void;
  onTransfer: (id: string) => void;
  canManage: boolean;
  opening: boolean;
  view: LedgerView;
  setView: Dispatch<SetStateAction<LedgerView>>;
}) {
  const { t, locale, timeZone } = useI18n();
  const cache = useQueryClient();
  const liveRevision = useInventoryLiveRevision();
  const { page, search, kind, reasonCode, warehouseId, anchor, revision } = view;
  const term = useDebounced(search.trim(), 200);
  const filters = { search: term, kind, reasonCode, warehouseId, anchor };
  const settled = term === search.trim();
  const ledger = useQuery({
    queryKey: ledgerPageKey(
      { page, term, kind, reasonCode, warehouseId, anchor, revision },
      liveRevision,
    ),
    queryFn: ({ signal }) => api().inventory.ledger({ page, ...filters }, signal),
    enabled: settled,
    placeholderData: (previous, previousQuery) => {
      const from = previousQuery?.queryKey[2];
      return from?.page === page &&
        from.term === term &&
        from.kind === kind &&
        from.reasonCode === reasonCode &&
        from.warehouseId === warehouseId &&
        from.anchor === anchor &&
        from.revision === revision
        ? previous
        : undefined;
    },
  });
  const data = ledger.data;
  const restored =
    ledger.error instanceof ApiError && ledger.error.code === "sync_generation_changed";
  useEffect(() => {
    if (!settled || anchor || !data?.anchor || ledger.isPlaceholderData) return;
    cache.setQueryData(
      ledgerPageKey(
        { page, term, kind, reasonCode, warehouseId, anchor: data.anchor, revision },
        liveRevision,
      ),
      data,
    );
    setView((current) => (current === view ? { ...current, anchor: data.anchor } : current));
  }, [
    anchor,
    cache,
    data,
    kind,
    ledger.isPlaceholderData,
    liveRevision,
    page,
    reasonCode,
    revision,
    setView,
    settled,
    term,
    view,
    warehouseId,
  ]);
  const warehouses = useQuery({
    queryKey: ["inventory", "warehouses"],
    queryFn: () => api().inventory.warehouses(),
  });
  const showLatest = (
    updated: Partial<Pick<LedgerView, "search" | "kind" | "reasonCode" | "warehouseId">> = {},
  ) =>
    setView((current) => ({
      ...current,
      ...updated,
      page: 1,
      anchor: undefined,
      revision: current.revision + 1,
    }));
  const goToPage = (number: number) =>
    setView((current) => ({ ...current, page: number, anchor: anchor ?? data?.anchor }));
  return (
    <section className="space-y-4" aria-label={t("pos.stockLedger")}>
      <div className="flex flex-wrap items-end gap-3">
        <TextField
          label={t("inventory.history.search")}
          value={search}
          maxLength={100}
          onChange={(e) => showLatest({ search: e.target.value })}
        />
        <SelectField
          label={t("inventory.movement")}
          value={kind ?? ""}
          onChange={(value) => showLatest({ kind: (value || undefined) as typeof kind })}
          options={[
            { value: "", label: t("pos.allMovements") },
            ...(
              ["opening", "receive", "consume", "count", "sale", "return", "transfer"] as const
            ).map((value) => ({
              value,
              label: t(
                value === "sale"
                  ? "pos.movementSale"
                  : value === "transfer"
                    ? "inventory.warehouse.transfer"
                    : `inventory.${value}`,
              ),
            })),
          ]}
        />
        <SelectField
          name="reasonCode"
          label={t("inventory.movementReasonCode")}
          value={reasonCode ?? ""}
          options={[
            { value: "", label: t("inventory.reasonCode.all") },
            ...stockMovementReasonCodeSchema.options.map((value) => ({
              value,
              label: t(`inventory.reasonCode.${value}`),
            })),
          ]}
          onChange={(value) =>
            showLatest({
              reasonCode: value ? stockMovementReasonCodeSchema.parse(value) : undefined,
            })
          }
        />
        <SelectField
          name="warehouse"
          label={t("inventory.warehouse.location")}
          value={warehouseId ?? ""}
          options={[
            { value: "", label: t("inventory.warehouse.all") },
            ...(warehouses.data?.warehouses.map((row) => ({
              value: row.id ?? "main",
              label: row.name ?? t("inventory.warehouse.main"),
            })) ?? []),
          ]}
          onChange={(value) => showLatest({ warehouseId: value || undefined })}
        />
        <Button variant="secondary" onClick={() => showLatest()}>
          {t("inventory.history.latest")}
        </Button>
        {settled && data && !ledger.isError && (
          <a
            className={buttonClasses({ variant: "secondary" })}
            href={stockLedgerExportHref({ ...filters, anchor: anchor ?? data.anchor })}
            download
          >
            {t("inventory.history.export")}
          </a>
        )}
      </div>
      <p role="status" className="min-h-5 text-sm text-muted">
        {restored
          ? t("inventory.history.restored")
          : data?.hasNewer
            ? t("inventory.history.newer")
            : ""}
      </p>
      {ledger.isPending ? (
        <Skeleton className="h-40" />
      ) : restored ? null : ledger.isError ? (
        <ErrorState error={ledger.error} onRetry={() => void ledger.refetch()} />
      ) : (
        <>
          <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
            {ledger.data.movements.map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-3 p-4">
                <div className="min-w-0 flex-1">
                  <h3 className="break-words font-semibold">{row.productName}</h3>
                  <p className="text-sm text-muted">
                    {new Intl.DateTimeFormat(locale, {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone,
                    }).format(new Date(row.createdAt))}{" "}
                    ·{" "}
                    {t(
                      row.transferId
                        ? "inventory.warehouse.transfer"
                        : row.kind === "sale"
                          ? "pos.movementSale"
                          : `inventory.${row.kind}`,
                    )}
                    {row.warehouseName && <> · {row.warehouseName}</>}
                  </p>
                  <p className="break-words text-sm">
                    <MovementReason movement={row} />
                  </p>
                </div>
                <strong className="tabular-nums">
                  {row.quantityDelta > 0 ? "+" : ""}
                  {row.quantityDelta}
                </strong>
                {row.transferId && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      if (row.transferId) onTransfer(row.transferId);
                    }}
                  >
                    {t("inventory.warehouse.viewTransfer")}
                  </Button>
                )}
                {row.receiptId && (
                  <Button
                    variant="ghost"
                    onClick={() => {
                      if (row.receiptId) onReceipt(row.receiptId);
                    }}
                  >
                    {t("inventory.receipts.view")}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  disabled={opening}
                  aria-label={
                    canManage ? undefined : t("inventory.viewNamed", { name: row.productName })
                  }
                  onClick={(event) => onOpen(row.productId, event.currentTarget)}
                >
                  {t(canManage ? "inventory.manage" : "inventory.view")}
                </Button>
              </li>
            ))}
            {!ledger.data.movements.length && (
              <li className="p-5 text-muted">{t("pos.noMovements")}</li>
            )}
          </ul>
          <div className="flex items-center gap-3">
            <Button variant="secondary" disabled={page === 1} onClick={() => goToPage(page - 1)}>
              {t("inventory.previous")}
            </Button>
            <span>{page}</span>
            <Button
              variant="secondary"
              disabled={page * ledger.data.pagination.pageSize >= ledger.data.pagination.total}
              onClick={() => goToPage(page + 1)}
            >
              {t("inventory.next")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

function inventoryTabLabel(value: InventoryTab) {
  return value === "products"
    ? "pos.inventoryOverview"
    : value === "movements"
      ? "pos.stockLedger"
      : value === "stock"
        ? "pos.stockCount"
        : value === "count"
          ? "inventory.count.tab"
          : value === "receipts"
            ? "inventory.receipts.title"
            : value === "orders"
              ? "inventory.orders.title"
              : value === "warehouses"
                ? "inventory.warehouse.title"
                : value === "usage"
                  ? "inventory.usage.tab"
                  : value === "expiry"
                    ? "inventory.expiry.tab"
                    : value === "shipments"
                      ? "chain.shipments.tab"
                      : value === "classifications"
                        ? "inventory.classification.title"
                        : "inventory.suppliers.title";
}
