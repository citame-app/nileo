import {
  type CreateProductInput,
  type InventoryBrandLogoInput,
  type InventoryClassificationInput,
  type InventoryClassificationReorder,
  internalUseResultSchema,
  type internalUseSchema,
  inventoryBrandLogoResultSchema,
  inventoryClassificationListSchema,
  inventoryClassificationOrderResultSchema,
  inventoryClassificationSchema,
  inventoryFacetsSchema,
  inventoryReportSchema,
  type LowStockAlertSettings,
  lowStockAlertStateSchema,
  type ProductBulkInput,
  type ProductPhotoInput,
  type ProductQuery,
  type PurchaseOrderCommand,
  type PurchaseOrderQuery,
  productBulkResultSchema,
  productHistorySchema,
  productListSchema,
  productPhotoVersionSchema,
  productSchema,
  purchaseOrderListSchema,
  purchaseOrderSchema,
  reviewedInventoryMovementsSchema,
  reviewedInventoryProductSchema,
  reviewedStockReceiptListSchema,
  reviewedStockReceiptSchema,
  reviewedSupplierSchema,
  type ServiceUsageInput,
  type StockLedgerFilters,
  type StockLedgerQuery,
  type StockLotDiscard,
  type StockLotQuery,
  type StockMovementInput,
  type StockReceiptInput,
  type StockReceiptQuery,
  type StockReturnInput,
  type StockTakeCommand,
  type StockTakeDraft,
  type StockTakeQuery,
  type StockTransferInput,
  type SupplierInput,
  type SupplierQuery,
  serviceUsageListSchema,
  serviceUsageSchema,
  stockLedgerSchema,
  stockLotListSchema,
  stockReceiptSchema,
  stockTakeListSchema,
  stockTakeSchema,
  stockTransferSchema,
  supplierListSchema,
  supplierSchema,
  type UpdateProductInput,
  type WarehouseInput,
  type WarehouseStockQuery,
  warehouseListSchema,
  warehouseSchema,
  warehouseStockSchema,
} from "@sob/contracts";
import { z } from "zod";
import type { ApiClient } from "./client";

const inventoryParams = ({ resellable, lowStock, ...query }: Partial<ProductQuery>) => ({
  ...query,
  resellable: resellable === undefined ? undefined : String(resellable),
  lowStock: lowStock === undefined ? undefined : String(lowStock),
});

function inventoryDownloadHref(
  path: "products" | "movements",
  filters: Record<string, string | number | undefined>,
) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters))
    if (value !== undefined) query.set(key, String(value));
  return `/api/admin/inventory/${path}/export${query.size ? `?${query}` : ""}`;
}

export const inventoryExportHref = (filters: Partial<ProductQuery>) =>
  inventoryDownloadHref("products", inventoryParams(filters));

export const stockLedgerExportHref = (filters: Partial<StockLedgerFilters>) =>
  inventoryDownloadHref("movements", filters);

export const lowStockAlertsKey = ["admin", "inventory", "alerts"] as const;
export const serviceUsageKey = ["admin", "inventory", "usage"] as const;
export const stockLotsKey = ["admin", "inventory", "lots"] as const;
export const stockTakesKey = ["inventory", "stock-takes"] as const;

export function inventoryEndpoints(client: ApiClient) {
  return {
    lowStockAlerts: (signal?: AbortSignal) =>
      client.get("/admin/inventory/alerts", lowStockAlertStateSchema, { signal }),
    setLowStockAlerts: (input: LowStockAlertSettings) =>
      client.put("/admin/inventory/alerts", input, lowStockAlertStateSchema),
    lots: (query: StockLotQuery, signal?: AbortSignal) =>
      client.get("/admin/inventory/lots", stockLotListSchema, {
        signal,
        query: {
          ...(query.productId ? { productId: query.productId } : {}),
          ...(query.expiring ? { expiring: "true" } : {}),
        },
      }),
    discardLot: (id: string, input: StockLotDiscard) =>
      client.post(`/admin/inventory/lots/${id}/discard`, input, productSchema),
    serviceUsage: (signal?: AbortSignal) =>
      client.get("/admin/inventory/usage", serviceUsageListSchema, { signal }),
    setServiceUsage: (serviceId: string, input: ServiceUsageInput) =>
      client.put(`/admin/inventory/usage/${serviceId}`, input, serviceUsageSchema),
    classifications: (signal?: AbortSignal) =>
      client.get("/admin/inventory/classifications", inventoryClassificationListSchema, { signal }),
    saveBrandLogo: (id: string, body: InventoryBrandLogoInput) =>
      client.put(
        `/admin/inventory/classifications/${id}/logo`,
        body,
        inventoryBrandLogoResultSchema,
      ),
    reorderClassifications: (body: InventoryClassificationReorder) =>
      client.put(
        "/admin/inventory/classifications/order",
        body,
        inventoryClassificationOrderResultSchema,
      ),
    saveClassification: (id: string, body: InventoryClassificationInput) =>
      client.put(`/admin/inventory/classifications/${id}`, body, inventoryClassificationSchema),
    warehouses: () => client.get("/admin/inventory/warehouses", warehouseListSchema),
    warehouseStock: (
      query: Partial<WarehouseStockQuery> & Pick<WarehouseStockQuery, "warehouseId">,
    ) => client.get("/admin/inventory/warehouse-stock", warehouseStockSchema, { query }),
    saveWarehouse: (id: string, body: WarehouseInput) =>
      client.put(`/admin/inventory/warehouses/${id}`, body, warehouseSchema),
    transfer: (id: string) => client.get(`/admin/inventory/transfers/${id}`, stockTransferSchema),
    saveTransfer: (id: string, body: StockTransferInput) =>
      client.put(`/admin/inventory/transfers/${id}`, body, stockTransferSchema),
    orders: (query: Partial<PurchaseOrderQuery> = {}) =>
      client.get("/admin/inventory/orders", purchaseOrderListSchema, { query }),
    order: (id: string) => client.get(`/admin/inventory/orders/${id}`, purchaseOrderSchema),
    saveOrder: (id: string, body: PurchaseOrderCommand) =>
      client.put(`/admin/inventory/orders/${id}`, body, purchaseOrderSchema),
    suppliers: ({ active, ...query }: Partial<SupplierQuery> = {}) =>
      client.get("/admin/inventory/suppliers", supplierListSchema, {
        query: { ...query, active: active === undefined ? undefined : String(active) },
      }),
    supplier: (id: string) =>
      client.get(`/admin/inventory/suppliers/${id}`, reviewedSupplierSchema),
    saveSupplier: (id: string, body: SupplierInput) =>
      client.put(`/admin/inventory/suppliers/${id}`, body, supplierSchema),
    receipts: (query: Partial<StockReceiptQuery> = {}) =>
      client.get("/admin/inventory/receipts", reviewedStockReceiptListSchema, { query }),
    receipt: (id: string) =>
      client.get(`/admin/inventory/receipts/${id}`, reviewedStockReceiptSchema),
    receive: (body: StockReceiptInput) =>
      client.post("/admin/inventory/receipts", body, stockReceiptSchema),
    facets: () => client.get("/admin/inventory/facets", inventoryFacetsSchema),
    ledger: (query: Partial<StockLedgerQuery> = {}, signal?: AbortSignal) =>
      client.get("/admin/inventory/movements", stockLedgerSchema, { query, signal }),
    report: (filters: Partial<ProductQuery>) =>
      client.get("/admin/inventory/products/report", inventoryReportSchema, {
        query: inventoryParams(filters),
      }),
    list: (query: Partial<ProductQuery> = {}, signal?: AbortSignal) =>
      client.get("/admin/inventory/products", productListSchema, {
        query: inventoryParams(query),
        signal,
      }),
    get: (id: string) =>
      client.get(`/admin/inventory/products/${id}`, reviewedInventoryProductSchema),
    savePhoto: (id: string, body: ProductPhotoInput) =>
      client.put(`/admin/inventory/products/${id}/photo`, body, productPhotoVersionSchema),
    create: (body: CreateProductInput) =>
      client.post("/admin/inventory/products", body, reviewedInventoryProductSchema),
    update: (id: string, body: UpdateProductInput) =>
      client.patch(`/admin/inventory/products/${id}`, body, reviewedInventoryProductSchema),
    /** One change ("acciones en bloque") applied to up to 100 products, all or nothing. */
    bulk: (body: ProductBulkInput) =>
      client.post("/admin/inventory/products/bulk", body, productBulkResultSchema),
    internalUse: (input: z.input<typeof internalUseSchema>) =>
      client.post("/admin/inventory/internal-use", input, internalUseResultSchema),
    move: (id: string, body: StockMovementInput) =>
      client.post(
        `/admin/inventory/products/${id}/movements`,
        body,
        reviewedInventoryProductSchema,
      ),
    movements: (id: string, page = 1) =>
      client.get(`/admin/inventory/products/${id}/movements`, reviewedInventoryMovementsSchema, {
        query: { page },
      }),
    history: (id: string, page = 1) =>
      client.get(`/admin/inventory/products/${id}/history`, productHistorySchema, {
        query: { page },
      }),
    stockTakes: (query: Partial<StockTakeQuery> = {}, signal?: AbortSignal) =>
      client.get("/admin/inventory/stock-takes", stockTakeListSchema, { query, signal }),
    stockTake: (id: string, signal?: AbortSignal) =>
      client.get(`/admin/inventory/stock-takes/${id}`, stockTakeSchema, { signal }),
    saveStockTake: (id: string, body: StockTakeDraft) =>
      client.put(`/admin/inventory/stock-takes/${id}`, body, stockTakeSchema),
    finishStockTake: (id: string, body: StockTakeCommand) =>
      client.post(`/admin/inventory/stock-takes/${id}/finish`, body, stockTakeSchema),
    deleteStockTake: (id: string, body: StockTakeCommand) =>
      client.post(`/admin/inventory/stock-takes/${id}/delete`, body, z.null()),
    returnStock: (body: StockReturnInput) =>
      client.post("/admin/inventory/returns", body, productSchema),
  };
}
