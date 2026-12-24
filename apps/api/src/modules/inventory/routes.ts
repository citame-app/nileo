import {
  createProductSchema,
  idSchema,
  internalUseSchema,
  inventoryBrandLogoInputSchema,
  inventoryClassificationInputSchema,
  inventoryClassificationReorderSchema,
  lowStockAlertSettingsSchema,
  productBulkInputSchema,
  productExportQuerySchema,
  productFiltersSchema,
  productHistoryQuerySchema,
  productPhotoInputSchema,
  productQuerySchema,
  purchaseOrderCommandSchema,
  purchaseOrderQuerySchema,
  serviceUsageInputSchema,
  stockLedgerFiltersSchema,
  stockLedgerQuerySchema,
  stockLotDiscardSchema,
  stockLotQuerySchema,
  stockMovementInputSchema,
  stockReceiptInputSchema,
  stockReceiptQuerySchema,
  stockReturnSchema,
  stockTakeCommandSchema,
  stockTakeDraftSchema,
  stockTakeQuerySchema,
  stockTransferInputSchema,
  supplierInputSchema,
  supplierQuerySchema,
  updatePackageContentSchema,
  updateProductSchema,
  warehouseInputSchema,
  warehouseStockQuerySchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import { requirePermission } from "../../auth/policy";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import { readInventoryBrandLogo, saveInventoryBrandLogo } from "./brand-logo";
import {
  listInventoryClassifications,
  reorderInventoryClassifications,
  saveInventoryClassification,
} from "./classifications";
import { productHistory } from "./history";
import { recordInternalUse } from "./internal-use";
import { exportStockLedger, inventoryFacets, stockLedger } from "./ledger";
import { discardLot, listLots } from "./lots";
import { getLowStockAlerts, setLowStockAlerts } from "./low-stock-alerts";
import { getPurchaseOrder, listPurchaseOrders, writePurchaseOrder } from "./orders";
import { readProductPhoto, saveProductPhoto } from "./photo";
import {
  getStockReceipt,
  getSupplier,
  listStockReceipts,
  listSuppliers,
  receiveStockDocument,
  saveSupplier,
} from "./receipts";
import { exportInventory, inventoryReport } from "./report";
import {
  bulkUpdateProducts,
  createProduct,
  getProduct,
  getStockAdjustment,
  listMovements,
  listProducts,
  moveStock,
  returnStock,
  updateProduct,
} from "./service";
import { listServiceUsage, setServiceUsage } from "./service-usage";
import {
  deleteStockTake,
  finishStockTake,
  getStockTake,
  listStockTakes,
  saveStockTakeDraft,
} from "./stock-takes";
import {
  getStockTransfer,
  listWarehouses,
  saveWarehouse,
  transferStock,
  warehouseInventory,
} from "./warehouses";

export function inventoryRoutes(deps: AppDeps) {
  const generation = deps.config.syncReplicaGeneration;
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      requirePermission(c.get("principal"), "readInventory");
      if (c.req.method !== "GET" && c.req.method !== "HEAD")
        requirePermission(c.get("principal"), "writeInventory");
      await next();
    })
    .get("/alerts", async (c) => c.json(await getLowStockAlerts(deps.db, c.get("principal"))))
    .put("/alerts", async (c) =>
      c.json(
        await setLowStockAlerts(
          deps.db,
          parseOrThrow(lowStockAlertSettingsSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .get("/lots", async (c) =>
      c.json(
        await listLots(
          deps.db,
          parseOrThrow(stockLotQuerySchema, c.req.query()),
          c.get("principal"),
          deps.now?.() ?? new Date(),
        ),
      ),
    )
    .post("/lots/:id/discard", async (c) =>
      c.json(
        await discardLot(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(stockLotDiscardSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .post("/internal-use", async (c) =>
      c.json(
        await recordInternalUse(
          deps.db,
          parseOrThrow(internalUseSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
        201,
      ),
    )
    .get("/usage", async (c) => c.json(await listServiceUsage(deps.db, c.get("principal"))))
    .put("/usage/:serviceId", async (c) =>
      c.json(
        await setServiceUsage(
          deps.db,
          parseOrThrow(idSchema, c.req.param("serviceId")).toLowerCase(),
          parseOrThrow(serviceUsageInputSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .get("/classifications", async (c) =>
      c.json(await listInventoryClassifications(deps.db, c.get("principal"), generation), 200, {
        "Cache-Control": "private, no-store",
      }),
    )
    .get("/classifications/:id/logo/:version", (c) =>
      readInventoryBrandLogo(
        deps.db,
        parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
        parseOrThrow(idSchema, c.req.param("version")).toLowerCase(),
        c.get("principal"),
      ),
    )
    .put("/classifications/:id/logo", async (c) =>
      c.json(
        await saveInventoryBrandLogo(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(inventoryBrandLogoInputSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .put("/classifications/order", async (c) =>
      c.json(
        await reorderInventoryClassifications(
          deps.db,
          parseOrThrow(inventoryClassificationReorderSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .put("/classifications/:id", async (c) =>
      c.json(
        await saveInventoryClassification(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(inventoryClassificationInputSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .get("/warehouses", async (c) =>
      c.json(await listWarehouses(deps.db, c.get("principal"), generation), 200, {
        "Cache-Control": "private, no-store",
      }),
    )
    .get("/warehouse-stock", async (c) =>
      c.json(
        await warehouseInventory(
          deps.db,
          parseOrThrow(warehouseStockQuerySchema, c.req.query()),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/warehouses/:id", async (c) =>
      c.json(
        await saveWarehouse(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(warehouseInputSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .get("/transfers/:id", async (c) =>
      c.json(
        await getStockTransfer(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/transfers/:id", async (c) =>
      c.json(
        await transferStock(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(stockTransferInputSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .get("/stock-adjustments/:id", async (c) =>
      c.json(
        await getStockAdjustment(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/stock-takes", async (c) =>
      c.json(
        await listStockTakes(
          deps.db,
          parseOrThrow(stockTakeQuerySchema, c.req.query()),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/stock-takes/:id", async (c) =>
      c.json(
        await getStockTake(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/stock-takes/:id", async (c) =>
      c.json(
        await saveStockTakeDraft(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(stockTakeDraftSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .post("/stock-takes/:id/finish", async (c) =>
      c.json(
        await finishStockTake(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          parseOrThrow(stockTakeCommandSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .post("/stock-takes/:id/delete", async (c) => {
      await deleteStockTake(
        deps.db,
        parseOrThrow(idSchema, c.req.param("id")),
        parseOrThrow(stockTakeCommandSchema, await readJson(c)),
        c.get("principal"),
        generation,
      );
      return c.body(null, 204);
    })
    .get("/facets", async (c) => c.json(await inventoryFacets(deps.db, c.get("principal"))))
    .get("/orders", async (c) =>
      c.json(
        await listPurchaseOrders(
          deps.db,
          parseOrThrow(purchaseOrderQuerySchema, c.req.query()),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/orders/:id", async (c) =>
      c.json(
        await getPurchaseOrder(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/orders/:id", async (c) =>
      c.json(
        await writePurchaseOrder(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")).toLowerCase(),
          parseOrThrow(purchaseOrderCommandSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/suppliers", async (c) =>
      c.json(
        await listSuppliers(
          deps.db,
          parseOrThrow(supplierQuerySchema, c.req.query()),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/suppliers/:id", async (c) =>
      c.json(
        {
          ...(await getSupplier(
            deps.db,
            parseOrThrow(idSchema, c.req.param("id")),
            c.get("principal"),
          )),
          generation,
        },
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .put("/suppliers/:id", async (c) =>
      c.json(
        await saveSupplier(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          parseOrThrow(supplierInputSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
      ),
    )
    .get("/receipts", async (c) =>
      c.json(
        {
          ...(await listStockReceipts(
            deps.db,
            parseOrThrow(stockReceiptQuerySchema, c.req.query()),
            c.get("principal"),
          )),
          generation,
        },
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/receipts/:id", async (c) =>
      c.json(
        {
          ...(await getStockReceipt(
            deps.db,
            parseOrThrow(idSchema, c.req.param("id")),
            c.get("principal"),
          )),
          generation,
        },
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .post("/receipts", async (c) =>
      c.json(
        await receiveStockDocument(
          deps.db,
          parseOrThrow(stockReceiptInputSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
        201,
      ),
    )
    .get("/products/report", async (c) =>
      c.json(
        await inventoryReport(
          deps.db,
          parseOrThrow(productFiltersSchema, c.req.query()),
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/products/export", (c) =>
      exportInventory(
        deps.db,
        parseOrThrow(productExportQuerySchema, c.req.query()),
        c.get("principal"),
        c.req.raw.method === "HEAD",
      ),
    )
    .get("/movements/export", (c) =>
      exportStockLedger(
        deps.db,
        parseOrThrow(stockLedgerFiltersSchema, c.req.query()),
        c.get("principal"),
        generation,
        c.req.raw.method === "HEAD",
      ),
    )
    .get("/movements", async (c) =>
      c.json(
        await stockLedger(
          deps.db,
          parseOrThrow(stockLedgerQuerySchema, c.req.query()),
          c.get("principal"),
          generation,
        ),
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/products", async (c) =>
      c.json(
        await listProducts(
          deps.db,
          parseOrThrow(productQuerySchema, c.req.query()),
          c.get("principal"),
        ),
      ),
    )
    .post("/products", async (c) =>
      c.json(
        {
          ...(await createProduct(
            deps.db,
            parseOrThrow(createProductSchema, await readJson(c)),
            c.get("principal"),
          )),
          inventoryGeneration: generation,
        },
        201,
      ),
    )
    .post("/products/bulk", async (c) =>
      c.json({
        ...(await bulkUpdateProducts(
          deps.db,
          parseOrThrow(productBulkInputSchema, await readJson(c)),
          c.get("principal"),
        )),
        inventoryGeneration: generation,
      }),
    )
    .get("/products/:id", async (c) =>
      c.json(
        {
          ...(await getProduct(
            deps.db,
            parseOrThrow(idSchema, c.req.param("id")),
            c.get("principal"),
          )),
          inventoryGeneration: generation,
        },
        200,
        { "Cache-Control": "private, no-store" },
      ),
    )
    .get("/products/:id/photo/:version", (c) =>
      readProductPhoto(
        deps.db,
        parseOrThrow(idSchema, c.req.param("id")),
        parseOrThrow(idSchema, c.req.param("version")),
        c.get("principal"),
      ),
    )
    .put("/products/:id/photo", async (c) =>
      c.json(
        await saveProductPhoto(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          parseOrThrow(productPhotoInputSchema, await readJson(c)),
          c.get("principal"),
        ),
      ),
    )
    .patch("/products/:id", async (c) =>
      c.json({
        ...(await updateProduct(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          parseOrThrow(updateProductSchema, await readJson(c)),
          c.get("principal"),
        )),
        inventoryGeneration: generation,
      }),
    )
    .patch("/products/:id/package-content", async (c) =>
      c.json({
        ...(await updateProduct(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          parseOrThrow(updatePackageContentSchema, await readJson(c)),
          c.get("principal"),
        )),
        inventoryGeneration: generation,
      }),
    )
    .get("/products/:id/history", async (c) => {
      const query = parseOrThrow(productHistoryQuerySchema, c.req.query());
      return c.json(
        await productHistory(
          deps.db,
          parseOrThrow(idSchema, c.req.param("id")),
          query.page,
          query.pageSize,
          c.get("principal"),
        ),
        200,
        { "Cache-Control": "private, no-store" },
      );
    })
    .get("/products/:id/movements", async (c) => {
      const query = parseOrThrow(productQuerySchema, c.req.query());
      return c.json(
        {
          ...(await listMovements(
            deps.db,
            parseOrThrow(idSchema, c.req.param("id")),
            query.page,
            query.pageSize,
            c.get("principal"),
          )),
          inventoryGeneration: generation,
        },
        200,
        { "Cache-Control": "private, no-store" },
      );
    })
    .post("/products/:id/movements", async (c) => {
      const movement = parseOrThrow(stockMovementInputSchema, await readJson(c));
      return c.json(
        {
          ...(await moveStock(
            deps.db,
            parseOrThrow(idSchema, c.req.param("id")),
            movement,
            c.get("principal"),
            generation,
          )),
          inventoryGeneration: generation,
        },
        201,
      );
    })
    .post("/returns", async (c) =>
      c.json(
        await returnStock(
          deps.db,
          parseOrThrow(stockReturnSchema, await readJson(c)),
          c.get("principal"),
          generation,
        ),
        201,
      ),
    );
}
