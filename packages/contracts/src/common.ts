import { z } from "zod";

export const idSchema = z.uuid();
export const requiredTextSchema = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => !value.includes("\u0000"));

export const syncGenerationSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);

/**
 * Maximum lengths of free text a caller can submit. Every request schema that accepts text uses
 * them, so one oversized field cannot bloat rows, sync payloads or notification emails.
 */
export const LIMITS = {
  name: 200,
  phone: 32,
  email: 254,
  notes: 2000,
  description: 2000,
  reason: 500,
} as const;

const firstSecond = Date.parse("0001-01-01T00:00:00Z");
const lastSecond = Date.parse("9999-12-31T23:59:59Z");

function supportedYear(value: string) {
  if (value.startsWith("0000-")) return false;
  if (!value.startsWith("0001-01-01T") && !value.startsWith("9999-12-31T")) return true;

  const fraction = value.match(/\.\d+/)?.[0] ?? "";
  const second = Date.parse(value.replace(fraction, ""));
  // PostgreSQL rounds the final half microsecond into year 10000. Date truncates it.
  if (second === lastSecond) return Number(fraction) * 1_000_000 < 999_999.5;
  return second >= firstSecond && second < lastSecond;
}

/** PostgreSQL 18 accepts up to 149 characters, including the ISO offset. */
export const instantSchema = z.iso
  .datetime({ offset: true })
  .max(149)
  .refine(supportedYear, "The year must be between 0001 and 9999, including in UTC");

/** Calendar date in the salon's local timezone, `YYYY-MM-DD`. */
export const localDateSchema = z.iso
  .date()
  .refine(supportedYear, "The year must be between 0001 and 9999");

/** 1-based page number from a query string. */
export const pageSchema = z.coerce.number().int().min(1);

/** Page size from a query string, capped at `max`. */
export const pageSizeSchema = (max: number) => z.coerce.number().int().min(1).max(max);

/** Echoes the window of a paged response. */
export const pageInfoSchema = z.object({
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  total: z.number().int().min(0),
});
export type PageInfo = z.infer<typeof pageInfoSchema>;
