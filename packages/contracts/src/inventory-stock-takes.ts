import { z } from "zod";
import {
  idSchema,
  instantSchema,
  localDateSchema,
  pageInfoSchema,
  syncGenerationSchema,
} from "./common";

/** A physical stock count of one location, kept as a numbered document. */
export const MAX_STOCK_TAKE_LINES = 2000;
const units = z.number().int().min(0).max(999999999);
const location = z.union([z.literal("main"), idSchema.transform((id) => id.toLowerCase())]);
const version = z.number().int().min(0).max(2147483646);
const note = z
  .string()
  .trim()
  .max(500)
  .refine((value) => !value.includes("\u0000"))
  .transform((value) => (value === "" ? null : value))
  .nullable();

export const stockTakeStatusSchema = z.enum(["draft", "finished"]);
export type StockTakeStatus = z.infer<typeof stockTakeStatusSchema>;

export const stockTakeLineInputSchema = z.strictObject({
  productId: idSchema.transform((id) => id.toLowerCase()),
  counted: units,
  /** Units the location held when this line was counted. */
  expected: units,
});

/** Creates a draft (version 0) or saves the next version of one. Lines replace the saved ones. */
export const stockTakeDraftSchema = z
  .strictObject({
    warehouseId: location,
    countedOn: localDateSchema,
    includeEmpty: z.boolean(),
    note,
    version,
    generation: syncGenerationSchema,
    lines: z.array(stockTakeLineInputSchema).max(MAX_STOCK_TAKE_LINES),
  })
  .refine(
    (value) => new Set(value.lines.map((line) => line.productId)).size === value.lines.length,
    {
      path: ["lines"],
    },
  );
export type StockTakeDraft = z.input<typeof stockTakeDraftSchema>;

export const stockTakeCommandSchema = z.strictObject({
  version: version.positive(),
  generation: syncGenerationSchema,
});
export type StockTakeCommand = z.infer<typeof stockTakeCommandSchema>;

export const stockTakeLineSchema = z.object({
  productId: idSchema,
  name: z.string(),
  sku: z.string(),
  unitLabel: z.string(),
  photoVersion: idSchema.optional(),
  counted: units,
  expected: units,
  recordedQuantity: units.nullable(),
  quantityDelta: z.number().int().nullable(),
  /** Present only to people who can read costs. */
  unitCostCents: z.number().int().nullable().optional(),
});

const summaryFields = {
  id: idSchema,
  number: z.number().int().positive(),
  status: stockTakeStatusSchema,
  version: version.positive(),
  warehouseId: idSchema.nullable(),
  warehouseName: z.string().nullable(),
  countedOn: localDateSchema,
  includeEmpty: z.boolean(),
  note: z.string().nullable(),
  lineCount: z.number().int().nonnegative(),
  updatedByName: z.string().nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  finishedAt: instantSchema.nullable(),
  differenceUnits: z.number().int().nullable(),
  /** Present only to people who can read costs. */
  differenceCostCents: z.number().int().nullable().optional(),
  productsMissingCost: z.number().int().nullable(),
};

export const stockTakeSummarySchema = z.object(summaryFields);
export type StockTakeSummary = z.infer<typeof stockTakeSummarySchema>;

export const stockTakeSchema = z.object({
  ...summaryFields,
  lines: z.array(stockTakeLineSchema),
  generation: syncGenerationSchema,
});
export type StockTake = z.infer<typeof stockTakeSchema>;

export const stockTakeQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).default(""),
  status: stockTakeStatusSchema.optional(),
});
export type StockTakeQuery = z.infer<typeof stockTakeQuerySchema>;

export const stockTakeListSchema = z.object({
  stockTakes: z.array(stockTakeSummarySchema),
  pagination: pageInfoSchema,
});
export type StockTakeList = z.infer<typeof stockTakeListSchema>;
