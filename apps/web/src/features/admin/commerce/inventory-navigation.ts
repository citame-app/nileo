import { idSchema, type PurchaseOrderQuery, purchaseOrderStatusSchema } from "@sob/contracts";

export const inventoryTabs = [
  "products",
  "movements",
  "stock",
  "count",
  "receipts",
  "suppliers",
  "orders",
  "warehouses",
  "usage",
  "expiry",
  "shipments",
  "classifications",
] as const;
export type InventoryTab = (typeof inventoryTabs)[number];

/** The sections grouped as reception thinks of them: five entries instead of twelve tabs. */
export const inventoryGroups = [
  { id: "products", tabs: ["products", "stock"] },
  { id: "movements", tabs: ["movements", "usage", "expiry"] },
  { id: "purchasing", tabs: ["receipts", "orders", "suppliers"] },
  { id: "counts", tabs: ["count"] },
  { id: "settings", tabs: ["warehouses", "classifications", "shipments"] },
] as const satisfies readonly { id: string; tabs: readonly InventoryTab[] }[];
export type InventoryGroup = (typeof inventoryGroups)[number]["id"];

export function inventoryGroupOf(tab: InventoryTab): InventoryGroup {
  return (
    inventoryGroups.find((group) => (group.tabs as readonly InventoryTab[]).includes(tab))?.id ??
    "products"
  );
}
export type SupplierStatus = "all" | "active" | "inactive";
export type InventoryNavigation = {
  inventoryTab?: InventoryTab;
  /** A product to open once, e.g. from the global search; cleared after it opens. */
  product?: string;
  receipt?: string;
  warehouse?: string;
  warehouseSearch?: string;
  transfer?: string;
  order?: string;
  orderSearch?: string;
  orderStatus?: PurchaseOrderQuery["status"];
  inventoryPage?: number;
  supplierSearch?: string;
  supplierStatus?: SupplierStatus;
};

export function parseInventoryNavigation(search: Record<string, unknown>): InventoryNavigation {
  const tab = inventoryTabs.find((value) => value === search.inventoryTab);
  const warehouse = idSchema.safeParse(search.warehouse);
  const warehouseTerm =
    typeof search.warehouseSearch === "string" ? search.warehouseSearch.slice(0, 100) : undefined;
  const transfer = idSchema.safeParse(search.transfer);
  const order = idSchema.safeParse(search.order);
  const orderStatus = purchaseOrderStatusSchema.safeParse(search.orderStatus);
  const orderSearch =
    typeof search.orderSearch === "string" ? search.orderSearch.slice(0, 100) : undefined;
  const receipt = idSchema.safeParse(search.receipt);
  const product = idSchema.safeParse(search.product);
  const page =
    typeof search.inventoryPage === "number" &&
    Number.isInteger(search.inventoryPage) &&
    search.inventoryPage > 1 &&
    search.inventoryPage <= 100000
      ? search.inventoryPage
      : undefined;
  const term =
    typeof search.supplierSearch === "string" ? search.supplierSearch.slice(0, 100) : undefined;
  const status =
    search.supplierStatus === "active" || search.supplierStatus === "inactive"
      ? search.supplierStatus
      : undefined;
  return {
    ...(tab && tab !== "products" ? { inventoryTab: tab } : {}),
    ...((!tab || tab === "products") && product.success ? { product: product.data } : {}),
    ...(tab === "warehouses" && warehouse.success ? { warehouse: warehouse.data } : {}),
    ...(tab === "warehouses" && warehouseTerm ? { warehouseSearch: warehouseTerm } : {}),
    ...(tab === "warehouses" && transfer.success ? { transfer: transfer.data } : {}),
    ...(tab === "receipts" && receipt.success ? { receipt: receipt.data } : {}),
    ...(tab === "orders" && order.success ? { order: order.data } : {}),
    ...(tab === "orders" && orderSearch ? { orderSearch } : {}),
    ...(tab === "orders" && orderStatus.success ? { orderStatus: orderStatus.data } : {}),
    ...((tab === "receipts" || tab === "suppliers" || tab === "orders" || tab === "warehouses") &&
    page
      ? { inventoryPage: page }
      : {}),
    ...(tab === "suppliers" && term ? { supplierSearch: term } : {}),
    ...(tab === "suppliers" && status ? { supplierStatus: status } : {}),
  };
}
