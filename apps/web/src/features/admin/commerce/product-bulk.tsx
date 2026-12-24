import {
  PRODUCT_BULK_MAX,
  type Product,
  type ProductBulkChange,
  productBulkChangeSchema,
} from "@sob/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { SelectField } from "~/components/ui/select-field";
import { ErrorState, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatMoney } from "~/lib/format";
import { StockDot, stockLevel } from "./product-insights";
import { ProductPhoto } from "./product-photo";
import { QuickStockAdjust } from "./quick-stock-adjust";

/** The Spanish VAT rates offered in bulk, in basis points (2100 = 21 %). */
const VAT_RATES = [2100, 1000, 400, 0] as const;

type BulkKind = ProductBulkChange["kind"] | "order";

/** Builds the change for the chosen action, or null while it is incomplete. */
export function bulkChange(
  kind: Exclude<BulkKind, "order">,
  value: string,
): ProductBulkChange | null {
  const candidate =
    kind === "active"
      ? { kind, active: value === "true" }
      : kind === "resellable"
        ? { kind, resellable: value === "true" }
        : kind === "category"
          ? { kind, categoryId: value || null }
          : kind === "tax"
            ? { kind, taxBasisPoints: Number(value) }
            : { kind, storageLocation: value.trim() || null };
  if ((kind === "active" || kind === "resellable" || kind === "tax") && value === "") return null;
  const parsed = productBulkChangeSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Products as a table with a selection column, the alternative to the card grid. */
export function ProductTable({
  products,
  selected,
  onToggle,
  onToggleAll,
  canSelect,
  opening,
  manageLabel,
  onOpen,
  userId,
  onAdjusted,
}: {
  products: Product[];
  selected: ReadonlyMap<string, Product>;
  onToggle: (product: Product) => void;
  onToggleAll: (products: Product[], select: boolean) => void;
  canSelect: boolean;
  opening: boolean;
  manageLabel: string;
  onOpen: (id: string, button: HTMLButtonElement) => void;
  /** When set, each row gets the quick ± stock adjustment. */
  onAdjusted?: () => void;
  userId?: string;
}) {
  const { t, locale } = useI18n();
  const allSelected = products.length > 0 && products.every((p) => selected.has(p.id));
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-surface">
      <table className="w-full min-w-[48rem] text-sm">
        <thead className="bg-sunken text-left text-muted">
          <tr>
            {canSelect && (
              <th scope="col" className="w-12 p-3">
                <Checkbox
                  aria-label={t("inventory.bulk.selectPage")}
                  checked={allSelected}
                  onChange={(event) => onToggleAll(products, event.currentTarget.checked)}
                  className="size-5"
                />
              </th>
            )}
            <th scope="col" className="p-3">
              {t("inventory.bulk.column.product")}
            </th>
            <th scope="col" className="p-3">
              {t("pos.category")}
            </th>
            <th scope="col" className="p-3 text-right">
              {t("inventory.bulk.column.price")}
            </th>
            <th scope="col" className="p-3 text-right">
              {t("inventory.bulk.column.available")}
            </th>
            <th scope="col" className="p-3">
              {t("inventory.location")}
            </th>
            <th scope="col" className="p-3">
              <span className="sr-only">{manageLabel}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {products.map((p) => (
            <tr
              key={p.id}
              className="border-t border-line"
              aria-selected={canSelect ? selected.has(p.id) : undefined}
            >
              {canSelect && (
                <td className="p-3">
                  <Checkbox
                    aria-label={t("inventory.bulk.selectNamed", { name: p.name })}
                    checked={selected.has(p.id)}
                    onChange={() => onToggle(p)}
                    className="size-5"
                  />
                </td>
              )}
              <td className="p-3">
                <div className="flex items-center gap-3">
                  {p.photoVersion ? (
                    <span className="product-table-thumb">
                      <ProductPhoto product={p} compact />
                    </span>
                  ) : (
                    <span aria-hidden="true" className="product-table-thumb is-empty">
                      {p.name.trim().charAt(0).toUpperCase()}
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block font-medium [overflow-wrap:break-word] hyphens-auto">
                      {p.name}
                    </span>
                    <span className="block text-muted">
                      {[p.brand, shortSku(p.sku)].filter(Boolean).join(" · ")}
                      {p.active ? "" : ` · ${t("inventory.inactive")}`}
                      {p.resellable === false ? ` · ${t("pos.internalUse")}` : ""}
                    </span>
                  </span>
                </div>
              </td>
              <td className="p-3">{p.category ?? "—"}</td>
              <td className="p-3 text-right tabular-nums">
                {formatMoney(p.priceCents, "EUR", locale)}
              </td>
              <td
                className={`p-3 text-right tabular-nums ${p.lowStock ? "font-medium text-danger-fg" : ""}`}
              >
                <span className="inline-flex items-center justify-end gap-2">
                  <StockDot level={stockLevel(p)} />
                  {p.available.toLocaleString(locale)}
                </span>
              </td>
              <td className="p-3">{p.storageLocation ?? "—"}</td>
              <td className="p-3 text-right">
                <div className="flex flex-nowrap items-center justify-end gap-2 whitespace-nowrap">
                  {onAdjusted && (
                    <QuickStockAdjust product={p} userId={userId} onSaved={onAdjusted} />
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={opening}
                    onClick={(event) => onOpen(p.id, event.currentTarget)}
                  >
                    {manageLabel}
                  </Button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Generated SKUs are long ids: show a readable prefix, keeping the full value as a tooltip elsewhere. */
/** Generated SKUs embed a UUID ("SKU-ae978bf8-…"): show its first block only. */
export function shortSku(sku: string) {
  const generated =
    /^([a-z]{1,6}[-_])?([0-9a-f]{8})-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.exec(
      sku,
    );
  if (generated) return `${generated[1] ?? ""}${generated[2]}…`;
  return /^[0-9a-f-]{20,}$/i.test(sku) ? `${sku.slice(0, 8)}…` : sku;
}

/** "Acciones en bloque" for the selected products. */
export function ProductBulkActions({
  selected,
  categories,
  onClear,
  onOrder,
}: {
  selected: ReadonlyMap<string, Product>;
  categories: { id: string; name: string }[];
  onClear: () => void;
  onOrder: (products: Product[]) => void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  const toast = useToast();
  const queries = useQueryClient();
  const [kind, setKind] = useState<BulkKind>("resellable");
  const [value, setValue] = useState("true");
  const [confirming, setConfirming] = useState(false);
  const count = selected.size;
  const apply = useMutation({
    mutationFn: (change: ProductBulkChange) =>
      api().inventory.bulk({ productIds: [...selected.keys()], change }),
    onSuccess: (result) => {
      toast.success(t("inventory.bulk.done", { count: result.updated }));
      setConfirming(false);
      onClear();
      void queries.invalidateQueries({ queryKey: ["inventory"] });
    },
  });
  if (count === 0) return null;
  const tooMany = count > PRODUCT_BULK_MAX;
  const change = kind === "order" ? null : bulkChange(kind, value);
  const choose = (next: BulkKind) => {
    setKind(next);
    setConfirming(false);
    apply.reset();
    setValue(
      next === "active" ? "false" : next === "resellable" ? "true" : next === "tax" ? "2100" : "",
    );
  };
  return (
    <section
      aria-label={t("inventory.bulk.title")}
      className="space-y-3 rounded-xl border border-accent bg-accent-soft p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-semibold" role="status">
          {t("inventory.bulk.selected", { count })}
        </p>
        <Button variant="ghost" size="sm" onClick={onClear}>
          {t("inventory.bulk.clear")}
        </Button>
      </div>
      {tooMany && (
        <p className="text-sm text-danger-fg">
          {t("inventory.bulk.tooMany", { max: PRODUCT_BULK_MAX })}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <SelectField
          label={t("inventory.bulk.action")}
          value={kind}
          options={[
            { value: "order", label: t("inventory.bulk.order") },
            { value: "resellable", label: t("inventory.bulk.resellable") },
            { value: "category", label: t("inventory.bulk.category") },
            { value: "tax", label: t("inventory.bulk.tax") },
            { value: "location", label: t("inventory.bulk.location") },
            { value: "active", label: t("inventory.bulk.archive") },
          ]}
          onChange={(next) => choose(next as BulkKind)}
        />
        {kind === "resellable" && (
          <SelectField
            label={t("pos.salesFilter")}
            value={value}
            options={[
              { value: "true", label: t("pos.retail") },
              { value: "false", label: t("pos.internalUse") },
            ]}
            onChange={setValue}
          />
        )}
        {kind === "active" && (
          <SelectField
            label={t("inventory.filter")}
            value={value}
            options={[
              { value: "false", label: t("inventory.archive") },
              { value: "true", label: t("inventory.restore") },
            ]}
            onChange={setValue}
          />
        )}
        {kind === "category" && (
          <SelectField
            label={t("pos.category")}
            value={value}
            options={[
              { value: "", label: t("inventory.classification.noValue") },
              ...categories.map((entry) => ({ value: entry.id, label: entry.name })),
            ]}
            onChange={setValue}
          />
        )}
        {kind === "tax" && (
          <SelectField
            label={t("inventory.tax")}
            value={value}
            options={VAT_RATES.map((rate) => ({ value: String(rate), label: `${rate / 100} %` }))}
            onChange={setValue}
          />
        )}
        {kind === "location" && (
          <TextField
            label={t("inventory.location")}
            value={value}
            maxLength={80}
            onChange={(event) => setValue(event.currentTarget.value)}
          />
        )}
        {kind === "order" ? (
          <Button disabled={!online} onClick={() => onOrder([...selected.values()])}>
            {t("inventory.bulk.order")}
          </Button>
        ) : confirming ? (
          <>
            <Button
              variant={kind === "active" && value === "false" ? "danger" : "primary"}
              loading={apply.isPending}
              disabled={!online || !change || tooMany}
              onClick={() => change && apply.mutate(change)}
            >
              {t("inventory.bulk.confirm", { count })}
            </Button>
            <Button variant="ghost" disabled={apply.isPending} onClick={() => setConfirming(false)}>
              {t("inventory.bulk.cancel")}
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            disabled={!online || !change || tooMany}
            onClick={() => setConfirming(true)}
          >
            {t("inventory.bulk.apply")}
          </Button>
        )}
      </div>
      {apply.isError && <ErrorState error={apply.error} />}
    </section>
  );
}
