import { z } from "zod";
import { idSchema, instantSchema, localDateSchema, pageInfoSchema } from "./common";
import { taxExemptionSchema, taxRegimeSchema } from "./tax";

/**
 * Fiscal invoices with VeriFactu records (Spain). Every settled receipt gets a simplified
 * invoice; a client can ask for a full one with their tax id, and refunds issue rectifying
 * invoices by differences. Records are hash-chained and carry the AEAT verification QR.
 * Submission to the AEAT is prepared but off until the salon installs its certificate.
 */
const DNI_LETTERS = "TRWAGMYFPDXBNJZSQVHLCKE";
const CIF_LETTERS = "JABCDEFGHI";

/** Spanish NIF: DNI, NIE or company CIF, with its control character. */
export function isSpanishTaxId(value: string): boolean {
  const id = value.toUpperCase();
  const person = /^([XYZ]|\d)(\d{7})([A-Z])$/.exec(id);
  if (person) {
    const lead = person[1] ?? "";
    const prefix = { X: "0", Y: "1", Z: "2" }[lead] ?? lead;
    return DNI_LETTERS[Number(`${prefix}${person[2]}`) % 23] === person[3];
  }
  const company = /^([ABCDEFGHJNPQRSUVW])(\d{7})([0-9A-J])$/.exec(id);
  if (!company) return false;
  const digits = company[2] ?? "";
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    const n = Number(digits[i]);
    if (i % 2 === 0) {
      const doubled = n * 2;
      sum += Math.floor(doubled / 10) + (doubled % 10);
    } else sum += n;
  }
  const control = (10 - (sum % 10)) % 10;
  const given = company[3] ?? "";
  const letterOnly = "KPQRSNW".includes(company[1] ?? "");
  const digitOnly = "ABEH".includes(company[1] ?? "");
  if (letterOnly) return given === CIF_LETTERS[control];
  if (digitOnly) return given === String(control);
  return given === String(control) || given === CIF_LETTERS[control];
}

export const taxIdSchema = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase().replace(/[\s.-]/g, ""))
  .refine(isSpanishTaxId, "Enter a valid Spanish NIF, NIE or CIF");

const seriesSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{1,6}$/, "Use 1 to 6 letters or digits");

export const fiscalInvoiceKindSchema = z.enum(["F1", "F2", "F3", "R1", "R5"]);
export type FiscalInvoiceKind = z.infer<typeof fiscalInvoiceKindSchema>;
export const fiscalEnvironmentSchema = z.enum(["test", "production"]);

export const fiscalSettingsSchema = z.object({
  enabled: z.boolean(),
  legalName: z.string(),
  taxId: z.string(),
  address: z.string(),
  simplifiedSeries: z.string(),
  fullSeries: z.string(),
  rectifyingSeries: z.string(),
  environment: fiscalEnvironmentSchema,
  enabledAt: instantSchema.nullable(),
  /** Submission to the AEAT needs the salon's certificate; until then records are kept. */
  declarationVersion: z.string().optional(),
  localSigning: z.boolean().optional(),
  submission: z.enum(["off", "test", "production"]),
  invoicesIssued: z.number().int().nonnegative(),
  canManage: z.boolean(),
  certificate: z.object({ expires: z.string(), fingerprint: z.string() }).nullable().optional(),
  certificateExternal: z.boolean().optional(),
});
export type FiscalSettings = z.infer<typeof fiscalSettingsSchema>;

export const updateFiscalSettingsSchema = z
  .object({
    enabled: z.boolean(),
    legalName: z.string().trim().max(120),
    taxId: z.string().trim().max(20),
    address: z.string().trim().max(300),
    simplifiedSeries: seriesSchema,
    fullSeries: seriesSchema,
    rectifyingSeries: seriesSchema,
    environment: fiscalEnvironmentSchema,
  })
  .refine((v) => new Set([v.simplifiedSeries, v.fullSeries, v.rectifyingSeries]).size === 3, {
    message: "Each series needs its own code",
    path: ["fullSeries"],
  })
  .refine((v) => !v.enabled || v.legalName.length > 0, {
    message: "Enter the legal name before issuing invoices",
    path: ["legalName"],
  })
  .refine((v) => !v.enabled || v.address.length > 0, {
    message: "Enter the fiscal address before issuing invoices",
    path: ["address"],
  })
  .refine((v) => !v.enabled || isSpanishTaxId(v.taxId.toUpperCase().replace(/[\s.-]/g, "")), {
    message: "Enter a valid Spanish NIF, NIE or CIF",
    path: ["taxId"],
  });
export type UpdateFiscalSettings = z.infer<typeof updateFiscalSettingsSchema>;

export const fiscalRecipientSchema = z.object({
  name: z.string().trim().min(1).max(120),
  taxId: taxIdSchema,
  address: z.string().trim().min(1).max(300),
});
export type FiscalRecipient = z.infer<typeof fiscalRecipientSchema>;

export const fiscalInvoiceLineSchema = z.object({
  description: z.string(),
  quantity: z.number().int(),
  unitAmountCents: z.number().int(),
  discountCents: z.number().int(),
  amountCents: z.number().int(),
  taxBasisPoints: z.number().int(),
  taxCents: z.number().int(),
  /** Exemption cause of a 0 % line; absent means not subject (N1). */
  exemption: taxExemptionSchema.optional(),
});
export const fiscalTaxBreakdownSchema = z.object({
  taxBasisPoints: z.number().int(),
  baseCents: z.number().int(),
  taxCents: z.number().int(),
  exemption: taxExemptionSchema.optional(),
});

export const fiscalInvoiceSchema = z.object({
  id: idSchema,
  kind: fiscalInvoiceKindSchema,
  number: z.string(),
  checkoutId: idSchema,
  refundId: idSchema.nullable(),
  /** Number of the invoice this one replaces (F3) or corrects (R1, R5). */
  corrects: z.string().nullable(),
  /** Number of the full invoice that replaced this simplified one. */
  replacedBy: z.string().nullable(),
  issuedAt: instantSchema,
  issueDate: localDateSchema,
  issuer: z.object({ name: z.string(), taxId: z.string(), address: z.string() }),
  /** Tax the invoice charges (IVA, IGIC or IPSI). Older servers omit it: IVA. */
  taxRegime: taxRegimeSchema.default("iva"),
  recipient: z.object({ name: z.string(), taxId: z.string(), address: z.string() }).nullable(),
  lines: z.array(fiscalInvoiceLineSchema),
  breakdown: z.array(fiscalTaxBreakdownSchema),
  totalCents: z.number().int(),
  taxCents: z.number().int(),
  hash: z.string(),
  previousHash: z.string().nullable(),
  recordTimestamp: z.string(),
  qrUrl: z.string(),
  aeatStatus: z.enum(["not_sent", "pending", "accepted", "rejected", "review", "cancelled"]),
});
export type FiscalInvoice = z.infer<typeof fiscalInvoiceSchema>;

export const checkoutInvoicesSchema = z.object({
  enabled: z.boolean(),
  /** True when the receipt will be invoiced once it is settled. */
  pending: z.boolean(),
  invoices: z.array(fiscalInvoiceSchema),
  canIssueFull: z.boolean(),
});
export type CheckoutInvoices = z.infer<typeof checkoutInvoicesSchema>;

export const fiscalInvoiceQuerySchema = z.object({
  from: localDateSchema.optional(),
  to: localDateSchema.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export const fiscalInvoicePageSchema = pageInfoSchema.extend({
  invoices: z.array(fiscalInvoiceSchema),
  /** True when every record's hash matches its content and the previous record. */
  chainValid: z.boolean(),
});
export type FiscalInvoicePage = z.infer<typeof fiscalInvoicePageSchema>;
