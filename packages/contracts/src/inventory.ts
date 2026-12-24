import { z } from "zod";
import { clientPhotoUploadSchema } from "./client-photos";
import { idempotencyKeySchema, moneyCentsSchema } from "./commerce";
import {
  idSchema,
  instantSchema,
  localDateSchema,
  pageInfoSchema,
  syncGenerationSchema,
} from "./common";
import {
  inventoryClassificationAssignmentSchema,
  inventoryClassificationPatchSchema,
} from "./inventory-classification";
import { stockLotInputSchema } from "./inventory-receipts";
import { taxExemptionSchema } from "./tax";

const quantity = z.number().int().min(0).max(999999999);
const recordedPackageContent = z.strictObject({
  quantity: z
    .string()
    .regex(/^\d{1,9}(?:\.\d{1,3})?$/)
    .refine((value) => Number(value) > 0),
  unit: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .refine((value) => !value.includes("\u0000")),
});
export const packageContentSchema = recordedPackageContent.extend({
  quantity: z
    .string()
    .trim()
    .regex(/^\d{1,9}(?:[.,]\d{1,3})?$/)
    .transform((value) => String(Number(value.replace(",", "."))))
    .pipe(recordedPackageContent.shape.quantity),
});
export type PackageContent = z.infer<typeof packageContentSchema>;
const sku = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .transform((value) => value.toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9._/-]*$/));
const barcode = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9._/-]+$/)
  .nullable();
const fields = {
  name: z.string().trim().min(1).max(160),
  sku: sku.optional(),
  barcode: barcode.optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  category: z.string().trim().min(1).max(100).nullable().optional(),
  brand: z.string().trim().min(1).max(100).nullable().optional(),
  classification: inventoryClassificationPatchSchema.optional(),
  resellable: z.boolean().optional(),
  targetStock: quantity.nullable().optional(),
  priceCents: moneyCentsSchema,
  costCents: moneyCentsSchema.nullable().optional(),
  /** Omitted on creation, the salon's default product VAT applies. */
  taxBasisPoints: z.number().int().min(0).max(10000).optional(),
  /** Exemption cause of a 0 % rate (E1–E6); null reports it as not subject (N1). */
  taxExemption: taxExemptionSchema.nullable().optional(),
  unitLabel: z.string().trim().min(1).max(20).default("unit"),
  packageContent: packageContentSchema.nullable().optional(),
  storageLocation: z.string().trim().max(80).nullable().optional(),
  lowStockThreshold: quantity.default(0),
};
export const createProductSchema = z
  .object({ ...fields, openingStock: quantity.default(0), idempotencyKey: idempotencyKeySchema })
  .strict();
export const updateProductSchema = z
  .object({
    ...fields,
    taxBasisPoints: z.number().int().min(0).max(10000),
    unitLabel: z.string().trim().min(1).max(20),
    lowStockThreshold: quantity,
    active: z.boolean(),
  })
  .partial()
  .extend({ version: z.number().int().positive() })
  .strict()
  .refine(
    (value) => Object.keys(value).some((key) => key !== "version"),
    "Provide a product change",
  );
export const updatePackageContentSchema = z.strictObject({
  version: z.number().int().positive(),
  packageContent: packageContentSchema.nullable(),
});
export const productFiltersSchema = z.object({
  search: z.string().trim().max(100).default(""),
  category: z.string().trim().max(100).optional(),
  brand: z.string().trim().max(100).optional(),
  categoryId: idSchema.optional(),
  subcategoryId: idSchema.optional(),
  brandId: idSchema.optional(),
  resellable: z.stringbool().optional(),
  active: z.enum(["active", "inactive", "all"]).default("active"),
  lowStock: z.stringbool().default(false),
});
export const productSortSchema = z.enum(["name_asc", "name_desc", "updated_desc", "stock_asc"]);
export type ProductSort = z.infer<typeof productSortSchema>;
export const productExportQuerySchema = productFiltersSchema.extend({
  sort: productSortSchema.default("name_asc"),
});
export const productQuerySchema = productExportQuerySchema.extend({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type ProductFilters = z.infer<typeof productFiltersSchema>;
export type ProductExportQuery = z.infer<typeof productExportQuerySchema>;

export const inventoryReportSchema = z.object({
  products: z.number().int().nonnegative(),
  onHand: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  lowStockProducts: z.number().int().nonnegative(),
  valuation: z
    .object({
      currency: z.literal("EUR"),
      knownCostCents: z.string().regex(/^\d+$/),
      productsMissingCost: z.number().int().nonnegative(),
    })
    .optional(),
});
const movementLocation = z.union([z.literal("main"), idSchema.transform((id) => id.toLowerCase())]);
/** Typed reason of a manual adjustment; the free-text `reason` stays as its note. */
export const stockMovementReasonCodeSchema = z.enum([
  "receipt",
  "internal_use",
  "breakage",
  "expired",
  "gift",
  "count_correction",
  "other",
]);
export type StockMovementReasonCode = z.infer<typeof stockMovementReasonCodeSchema>;
const movementFields = z.strictObject({
  warehouseId: movementLocation.optional(),
  quantity,
  /** Free text; at least three characters unless a typed `reasonCode` explains the movement. */
  reason: z
    .string()
    .trim()
    .max(300)
    .refine((value) => !value.includes("\u0000")),
  reasonCode: stockMovementReasonCodeSchema.optional(),
  version: z.number().int().positive().max(2147483646),
});
/** Who a salon use was for and who used it; both optional. */
const usagePeople = {
  clientId: idSchema.transform((id) => id.toLowerCase()).optional(),
  staffId: idSchema.transform((id) => id.toLowerCase()).optional(),
};
function requireReason(
  value: { reason: string; reasonCode?: StockMovementReasonCode | undefined },
  ctx: z.RefinementCtx,
) {
  if (value.reasonCode === undefined && value.reason.length < 3)
    ctx.addIssue({
      code: "too_small",
      origin: "string",
      minimum: 3,
      inclusive: true,
      path: ["reason"],
      message: "Explain the movement or choose a reason",
    });
}
const movementReviewFields = movementFields.extend({
  idempotencyKey: idempotencyKeySchema,
  generation: syncGenerationSchema,
  actorUserId: z.string().min(1).max(200).optional(),
});
export const stockMovementInputSchema = z
  .discriminatedUnion("kind", [
    movementReviewFields.extend({
      kind: z.literal("receive"),
      quantity: quantity.positive(),
      lot: stockLotInputSchema.optional(),
    }),
    movementReviewFields.extend({
      kind: z.literal("consume"),
      quantity: quantity.positive(),
      ...usagePeople,
    }),
    movementReviewFields.extend({ kind: z.literal("count") }),
  ])
  .superRefine(requireReason);

const movementProposalFields = movementFields.extend({
  id: idSchema.transform((id) => id.toLowerCase()),
  productId: idSchema.transform((id) => id.toLowerCase()),
  warehouseId: movementLocation,
  reviewedOnHand: quantity,
});
export const stockMovementSyncPayloadSchema = z
  .discriminatedUnion("kind", [
    movementProposalFields.extend({ kind: z.literal("receive"), quantity: quantity.positive() }),
    movementProposalFields.extend({
      kind: z.literal("consume"),
      quantity: quantity.positive(),
      ...usagePeople,
    }),
    movementProposalFields.extend({ kind: z.literal("count") }),
  ])
  .superRefine(requireReason);

export const stockReturnSchema = z
  .object({
    checkoutLineId: idSchema,
    actorUserId: z.string().min(1).max(200).optional(),
    generation: syncGenerationSchema.optional(),
    quantity: quantity.positive(),
    reason: z.string().trim().min(3).max(300),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();
export const productSchema = z.object({
  id: idSchema,
  name: z.string(),
  photoVersion: idSchema.optional(),
  sku: z.string(),
  barcode: z.string().nullable(),
  description: z.string().nullable(),
  category: z.string().nullable().optional(),
  brand: z.string().nullable().optional(),
  classification: inventoryClassificationAssignmentSchema.optional(),
  resellable: z.boolean().optional(),
  targetStock: quantity.nullable().optional(),
  priceCents: moneyCentsSchema,
  currency: z.literal("EUR"),
  costCents: moneyCentsSchema.nullable().optional(),
  /** Purchase costs; only for people who can read costs. */
  costing: z
    .object({
      lastCostCents: moneyCentsSchema.nullable(),
      lastCostAt: instantSchema.nullable(),
      averageCostCents: moneyCentsSchema.nullable(),
      /** On-hand units at the average cost, or at the reference cost without purchase prices. */
      stockValueCents: z.string().regex(/^\d+$/).nullable(),
      /** Sale price net of tax minus the average (or reference) cost; can be negative. */
      unitMarginCents: z.number().int().nullable(),
    })
    .optional(),
  taxBasisPoints: z.number().int(),
  taxExemption: taxExemptionSchema.nullable().optional(),
  unitLabel: z.string(),
  packageContent: recordedPackageContent.nullable().optional(),
  canManage: z.boolean().optional(),
  inventoryGeneration: syncGenerationSchema.optional(),
  storageLocation: z.string().nullable(),
  active: z.boolean(),
  stockOnHand: quantity,
  stockReserved: quantity,
  available: quantity,
  stockAllocated: quantity.optional(),
  sellableAvailable: quantity.optional(),
  lowStockThreshold: quantity,
  lowStock: z.boolean(),
  version: z.number().int().positive(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
});
export const productPhotoVersionSchema = z.strictObject({ version: idSchema.nullable() });
export const productPhotoInputSchema = productPhotoVersionSchema.extend({
  imageBase64: clientPhotoUploadSchema.shape.imageBase64.nullable(),
});
export type ProductPhotoInput = z.infer<typeof productPhotoInputSchema>;
/** Products one bulk action can change at once. */
export const PRODUCT_BULK_MAX = 100;
/** One change applied to every selected product ("Productos → acciones en bloque"). */
export const productBulkChangeSchema = z.discriminatedUnion("kind", [
  /** Archive (false) or restore (true). */
  z.strictObject({ kind: z.literal("active"), active: z.boolean() }),
  /** Sold at the counter (true) or internal use only (false). */
  z.strictObject({ kind: z.literal("resellable"), resellable: z.boolean() }),
  /** Catalogue category; the subcategory is cleared when the category changes. */
  z.strictObject({ kind: z.literal("category"), categoryId: idSchema.nullable() }),
  z.strictObject({ kind: z.literal("tax"), taxBasisPoints: z.number().int().min(0).max(10000) }),
  z.strictObject({
    kind: z.literal("location"),
    storageLocation: z.string().trim().max(80).nullable(),
  }),
]);
export type ProductBulkChange = z.infer<typeof productBulkChangeSchema>;
export const productBulkInputSchema = z.strictObject({
  productIds: z
    .array(idSchema)
    .min(1)
    .max(PRODUCT_BULK_MAX)
    .refine(
      (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
      "Choose each product once",
    ),
  change: productBulkChangeSchema,
});
export type ProductBulkInput = z.infer<typeof productBulkInputSchema>;
export const productListSchema = z.object({
  products: z.array(productSchema),
  pagination: pageInfoSchema,
});
export const stockMovementSchema = z.object({
  id: idSchema,
  productId: idSchema,
  kind: z.enum(["opening", "receive", "consume", "count", "sale", "return"]),
  quantityDelta: z.number().int(),
  reason: z.string(),
  reasonCode: stockMovementReasonCodeSchema.optional(),
  clientId: idSchema.optional(),
  clientName: z.string().optional(),
  staffId: idSchema.optional(),
  staffName: z.string().optional(),
  unitCostCents: moneyCentsSchema.nullable().optional(),
  checkoutLineId: idSchema.nullable(),
  receiptId: idSchema.optional(),
  warehouseId: idSchema.optional(),
  warehouseName: z.string().optional(),
  transferId: idSchema.optional(),
  createdAt: instantSchema,
});
export type StockMovement = z.infer<typeof stockMovementSchema>;
export const stockMovementListSchema = z.object({
  movements: z.array(stockMovementSchema),
  pagination: pageInfoSchema,
  inventoryGeneration: syncGenerationSchema.optional(),
});
export const reviewedInventoryProductSchema = productSchema.extend({
  inventoryGeneration: syncGenerationSchema,
});
export const reviewedInventoryMovementsSchema = stockMovementListSchema.extend({
  inventoryGeneration: syncGenerationSchema,
});
export type Product = z.infer<typeof productSchema>;
export type CreateProductInput = z.infer<typeof createProductSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
export const productBulkResultSchema = z.object({
  updated: z.number().int().min(0).max(PRODUCT_BULK_MAX),
  products: z.array(productSchema).max(PRODUCT_BULK_MAX),
});
export type ProductBulkResult = z.infer<typeof productBulkResultSchema>;
export type ProductQuery = z.infer<typeof productQuerySchema>;
export type StockMovementInput = z.infer<typeof stockMovementInputSchema>;
export type StockReturnInput = z.infer<typeof stockReturnSchema>;

export const inventoryFacetsSchema = z.object({
  categories: z.array(z.string()),
  brands: z.array(z.string()),
});
const stockLedgerAnchorSchema = z
  .templateLiteral([syncGenerationSchema, "~", z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/)])
  .refine((value) => BigInt(value.slice(value.indexOf("~") + 1)) <= 9_223_372_036_854_775_807n);
export const stockLedgerFiltersSchema = z.object({
  kind: z.enum(["opening", "receive", "consume", "count", "sale", "return", "transfer"]).optional(),
  warehouseId: z
    .union([z.literal("main"), idSchema.transform((id) => id.toLowerCase())])
    .optional(),
  reasonCode: stockMovementReasonCodeSchema.optional(),
  search: z.string().trim().max(100).default(""),
  anchor: stockLedgerAnchorSchema.optional(),
});
export type StockLedgerFilters = z.infer<typeof stockLedgerFiltersSchema>;
export const stockLedgerQuerySchema = stockLedgerFiltersSchema.extend({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export const stockLedgerSchema = z.object({
  movements: z.array(stockMovementSchema.extend({ productName: z.string(), sku: z.string() })),
  pagination: pageInfoSchema,
  anchor: stockLedgerAnchorSchema.optional(),
  hasNewer: z.boolean().optional(),
});
export type StockLedgerQuery = z.infer<typeof stockLedgerQuerySchema>;

/** Salon-wide switch for the low-stock emails sent to the owner and managers. */
export const lowStockAlertSettingsSchema = z.object({ enabled: z.boolean() }).strict();
export type LowStockAlertSettings = z.infer<typeof lowStockAlertSettingsSchema>;
export const lowStockAlertStateSchema = z.object({ enabled: z.boolean(), canManage: z.boolean() });
export type LowStockAlertState = z.infer<typeof lowStockAlertStateSchema>;

/** Stock units a service uses up; up to three decimals so 0.25 means a quarter of a unit. */
export const serviceUsageQuantitySchema = z
  .string()
  .trim()
  .regex(/^\d{1,4}(?:[.,]\d{1,3})?$/)
  .transform((value) => String(Number(value.replace(",", "."))))
  .refine((value) => Number(value) > 0 && Number(value) <= 9999);
export const serviceUsageInputSchema = z
  .object({
    products: z
      .array(z.strictObject({ productId: idSchema, quantity: serviceUsageQuantitySchema }))
      .max(20)
      .refine((rows) => new Set(rows.map((row) => row.productId)).size === rows.length),
  })
  .strict();
export type ServiceUsageInput = z.input<typeof serviceUsageInputSchema>;
export const serviceUsageSchema = z.object({
  serviceId: idSchema,
  serviceName: z.string(),
  products: z.array(
    z.object({
      productId: idSchema,
      name: z.string(),
      unitLabel: z.string(),
      active: z.boolean(),
      quantity: z.string(),
    }),
  ),
});
export type ServiceUsage = z.infer<typeof serviceUsageSchema>;
export const serviceUsageListSchema = z.object({
  services: z.array(serviceUsageSchema),
  canManage: z.boolean(),
});
export type ServiceUsageList = z.infer<typeof serviceUsageListSchema>;

export const stockLotSchema = z.object({
  id: idSchema,
  productId: idSchema,
  productName: z.string(),
  unitLabel: z.string(),
  code: z.string().nullable(),
  expiresOn: localDateSchema.nullable(),
  receivedQuantity: z.number().int().positive(),
  quantity: z.number().int().nonnegative(),
  receiptId: idSchema.nullable(),
  createdAt: instantSchema,
});
export type StockLot = z.infer<typeof stockLotSchema>;
export const stockLotListSchema = z.object({
  lots: z.array(stockLotSchema),
  today: localDateSchema,
  warningDays: z.number().int().positive(),
  canManage: z.boolean(),
});
export type StockLotList = z.infer<typeof stockLotListSchema>;
export const stockLotQuerySchema = z.object({
  productId: idSchema.optional(),
  expiring: z.stringbool().optional(),
});
export type StockLotQuery = z.infer<typeof stockLotQuerySchema>;
export const stockLotDiscardSchema = z.strictObject({
  quantity: quantity.positive(),
  reason: z.string().trim().min(3).max(300),
  idempotencyKey: idempotencyKeySchema,
});
export type StockLotDiscard = z.infer<typeof stockLotDiscardSchema>;

/** One field of a product change, with the values before and after it, ready to format. */
export const productChangeValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const productChangeSchema = z.object({
  field: z.string(),
  /** Absent on changes recorded before values were kept. */
  before: productChangeValueSchema.optional(),
  after: productChangeValueSchema.optional(),
});
export type ProductChange = z.infer<typeof productChangeSchema>;
export const productHistoryEntrySchema = z.object({
  id: idSchema,
  action: z.enum(["created", "updated"]),
  at: instantSchema,
  actorName: z.string().nullable(),
  changes: z.array(productChangeSchema),
});
export type ProductHistoryEntry = z.infer<typeof productHistoryEntrySchema>;
export const productHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export const productHistorySchema = z.object({
  entries: z.array(productHistoryEntrySchema),
  pagination: pageInfoSchema,
});
export type ProductHistory = z.infer<typeof productHistorySchema>;

/**
 * Products the salon uses itself, recorded from the counter without a sale ("Consumo interno").
 * Each line becomes a stock consumption with the `internal_use` reason.
 */
export const internalUseSchema = z.strictObject({
  lines: z
    .array(
      z.strictObject({
        productId: idSchema.transform((id) => id.toLowerCase()),
        quantity: quantity.positive(),
      }),
    )
    .min(1)
    .max(50)
    .refine((lines) => new Set(lines.map((line) => line.productId)).size === lines.length, {
      message: "List each product once",
    }),
  /** Optional note; the typed reason already explains the movement. */
  reason: z.string().trim().max(300).default(""),
  /** Professional who used the products. */
  staffId: idSchema.transform((id) => id.toLowerCase()).optional(),
  /** Client the products were used on, if any. */
  clientId: idSchema.transform((id) => id.toLowerCase()).optional(),
  idempotencyKey: idempotencyKeySchema,
});
export type InternalUseInput = z.infer<typeof internalUseSchema>;
export const internalUseResultSchema = z.object({
  products: z.array(z.object({ id: idSchema, name: z.string(), available: quantity })),
});
export type InternalUseResult = z.infer<typeof internalUseResultSchema>;
