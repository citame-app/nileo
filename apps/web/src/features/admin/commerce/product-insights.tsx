import type { Product, ProductChange, StockMovement } from "@sob/contracts";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useId } from "react";
import { Button } from "~/components/ui/button";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { cn } from "~/lib/cn";
import { formatMoney } from "~/lib/format";
import { stockValue } from "./money";

/** Last purchase price, average cost, stock value and unit margin; only with cost access. */
export function ProductCosting({ product }: { product: Product }) {
  const { t, locale, timeZone } = useI18n();
  const costing = product.costing;
  if (!costing) return null;
  const money = (cents: number | null) =>
    cents === null ? "—" : formatMoney(cents, product.currency, locale);
  return (
    <section className="space-y-3 rounded-xl border border-line bg-surface p-4">
      <h3 className="font-semibold">{t("inventory.costing.title")}</h3>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <div className="min-w-0">
          <dt className="text-sm text-muted">{t("inventory.costing.lastCost")}</dt>
          <dd className="font-medium tabular-nums">
            {costing.lastCostCents === null ? (
              <span className="text-muted">{t("inventory.costing.none")}</span>
            ) : (
              <>
                <span>{money(costing.lastCostCents)}</span>
                {costing.lastCostAt && (
                  <span className="block text-sm font-normal text-muted">
                    {new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone }).format(
                      new Date(costing.lastCostAt),
                    )}
                  </span>
                )}
              </>
            )}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-sm text-muted">{t("inventory.costing.average")}</dt>
          <dd className="font-medium tabular-nums">{money(costing.averageCostCents)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-sm text-muted">{t("inventory.costing.stockValue")}</dt>
          <dd className="font-medium tabular-nums">
            {costing.stockValueCents === null ? "—" : stockValue(costing.stockValueCents, locale)}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-sm text-muted">{t("inventory.costing.margin")}</dt>
          <dd
            className={`font-medium tabular-nums ${
              (costing.unitMarginCents ?? 0) < 0 ? "text-danger-fg" : ""
            }`}
          >
            {costing.unitMarginCents === null
              ? "—"
              : costing.unitMarginCents < 0
                ? `−${money(-costing.unitMarginCents)}`
                : money(costing.unitMarginCents)}
          </dd>
        </div>
      </dl>
      <p className="text-sm text-muted">{t("inventory.costing.help")}</p>
    </section>
  );
}

const FIELD_LABELS = {
  name: "inventory.field.name",
  sku: "inventory.field.sku",
  barcode: "inventory.field.barcode",
  description: "inventory.field.description",
  category: "inventory.field.category",
  subcategory: "inventory.field.subcategory",
  brand: "inventory.field.brand",
  resellable: "inventory.field.resellable",
  priceCents: "inventory.field.priceCents",
  costCents: "inventory.field.costCents",
  taxBasisPoints: "inventory.field.taxBasisPoints",
  unitLabel: "inventory.field.unitLabel",
  packageContent: "inventory.field.packageContent",
  storageLocation: "inventory.field.storageLocation",
  lowStockThreshold: "inventory.field.lowStockThreshold",
  targetStock: "inventory.field.targetStock",
  active: "inventory.field.active",
  classification: "inventory.field.classification",
} as const;
const MONEY_FIELDS = new Set(["priceCents", "costCents"]);

export function useChangeFormatter() {
  const { t, locale } = useI18n();
  const label = (field: string) =>
    field in FIELD_LABELS ? t(FIELD_LABELS[field as keyof typeof FIELD_LABELS]) : field;
  const value = (field: string, raw: ProductChange["after"]) => {
    if (raw === null || raw === undefined || raw === "") return "—";
    if (typeof raw === "boolean") return t(raw ? "inventory.changes.yes" : "inventory.changes.no");
    if (typeof raw === "number") {
      if (MONEY_FIELDS.has(field)) return formatMoney(raw, "EUR", locale);
      if (field === "taxBasisPoints")
        return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 }).format(
          raw / 10000,
        );
      return raw.toLocaleString(locale);
    }
    return raw;
  };
  return (change: ProductChange) =>
    "before" in change || "after" in change
      ? `${label(change.field)}: ${value(change.field, change.before)} → ${value(change.field, change.after)}`
      : label(change.field);
}

/** Changes to the product, newest first, with the values before and after and who made them. */
export function ProductChangeHistory({ productId }: { productId: string }) {
  const { t, locale, timeZone } = useI18n();
  const describe = useChangeFormatter();
  const history = useInfiniteQuery({
    queryKey: ["inventory", productId, "history"],
    queryFn: ({ pageParam }) => api().inventory.history(productId, pageParam),
    initialPageParam: 1,
    getNextPageParam: (last) =>
      last.pagination.page * last.pagination.pageSize < last.pagination.total
        ? last.pagination.page + 1
        : undefined,
  });
  const entries = history.data?.pages.flatMap((page) => page.entries) ?? [];
  return (
    <section className="space-y-3">
      <h3 className="text-heading">{t("inventory.changes.title")}</h3>
      {history.isPending ? (
        <Skeleton className="h-20" />
      ) : history.isError ? (
        <ErrorState error={history.error} onRetry={() => void history.refetch()} />
      ) : entries.length === 0 ? (
        <p className="text-sm text-muted">{t("inventory.changes.empty")}</p>
      ) : (
        <>
          <ol className="divide-y divide-line">
            {entries.map((entry) => (
              <li key={entry.id} className="space-y-1 py-3">
                <p className="flex flex-wrap gap-x-2 text-sm text-muted">
                  <time dateTime={entry.at}>
                    {new Intl.DateTimeFormat(locale, {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone,
                    }).format(new Date(entry.at))}
                  </time>
                  <span>{entry.actorName ?? t("inventory.changes.unknownUser")}</span>
                </p>
                {entry.action === "created" ? (
                  <p className="font-medium">{t("inventory.changes.created")}</p>
                ) : entry.changes.length === 0 ? (
                  <p className="font-medium">{t("inventory.changes.updated")}</p>
                ) : (
                  <ul className="space-y-0.5">
                    {entry.changes.map((change) => (
                      <li key={change.field} className="break-words">
                        {describe(change)}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
          {history.hasNextPage && (
            <Button
              variant="secondary"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t("inventory.changes.more")}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

type MovementDetails = Pick<
  StockMovement,
  "reason" | "reasonCode" | "clientName" | "staffName" | "clientId" | "staffId"
>;

const SYSTEM_REASONS = {
  "Opening stock": "inventory.systemReason.opening",
  "Checkout settled": "inventory.systemReason.checkout",
  "Used in a completed appointment": "inventory.systemReason.appointment",
  "Appointment usage returned after a status correction":
    "inventory.systemReason.appointmentReturned",
} as const;

/** The API writes fixed English reasons for automatic movements; show them in the reader's language. */
export function movementReasonText(t: ReturnType<typeof useI18n>["t"], reason: string) {
  return reason in SYSTEM_REASONS
    ? t(SYSTEM_REASONS[reason as keyof typeof SYSTEM_REASONS])
    : reason;
}

/** Reason of a movement: its typed label and note, then who it was for and who used it. */
export function MovementReason({ movement }: { movement: MovementDetails }) {
  const { t } = useI18n();
  const note = movement.reason && movement.reason !== movement.reasonCode ? movement.reason : null;
  const people = [
    movement.clientName ? t("inventory.movementFor", { name: movement.clientName }) : null,
    movement.staffName ? t("inventory.movementBy", { name: movement.staffName }) : null,
  ].filter(Boolean);
  return (
    <>
      <span className="break-words">
        {movement.reasonCode && (
          <strong className="font-medium">
            {t(`inventory.reasonCode.${movement.reasonCode}`)}
          </strong>
        )}
        {movement.reasonCode && note && " · "}
        {note && movementReasonText(t, note)}
      </span>
      {people.length > 0 && <span className="block text-sm text-muted">{people.join(" · ")}</span>}
    </>
  );
}

/** Opens the point of sale with this product in the basket. */
export function SellProductButton({
  product,
  onSell,
}: {
  product: Product;
  onSell: (product: Product) => void;
}) {
  const { t } = useI18n();
  const reason = !product.active
    ? "inventory.sellBlocked.archived"
    : product.resellable === false
      ? "inventory.sellBlocked.notForSale"
      : (product.sellableAvailable ?? product.available) <= 0
        ? "inventory.sellBlocked.noStock"
        : null;
  const reasonId = useId();
  return (
    <span className="inline-flex flex-col gap-1">
      <Button
        disabled={reason !== null}
        aria-describedby={reason ? reasonId : undefined}
        onClick={() => onSell(product)}
      >
        {t("inventory.sell")}
      </Button>
      {reason && (
        <span id={reasonId} className="max-w-56 text-xs text-muted">
          {t(reason)}
        </span>
      )}
    </span>
  );
}

/** Stored units keep the API's neutral default "unit": show it in the reader's language. */
export function unitName(t: ReturnType<typeof useI18n>["t"], label: string) {
  return label === "unit" ? t("inventory.unitDefault") : label;
}

export type StockLevel = "ok" | "low" | "out";
export function stockLevel(product: Pick<Product, "available" | "lowStock">): StockLevel {
  return product.available <= 0 ? "out" : product.lowStock ? "low" : "ok";
}
/** Coloured stock indicator; the label keeps it meaningful without colour. */
export function StockDot({ level }: { level: StockLevel }) {
  const { t } = useI18n();
  return (
    <span
      role="img"
      aria-label={t(`inventory.level.${level}`)}
      title={t(`inventory.level.${level}`)}
      className={cn(
        "inline-block size-2.5 shrink-0 rounded-full",
        level === "ok" ? "bg-success-fg" : level === "low" ? "bg-warning-fg" : "bg-danger-fg",
      )}
    />
  );
}
