import { z } from "zod";
import { idSchema, instantSchema } from "./common";

/**
 * Instagram professional account linked to import its posts into the portfolio. Imports
 * become private drafts; publishing keeps the usual permission confirmation.
 */
export const instagramConnectionSchema = z.object({
  connected: z.boolean(),
  username: z.string().nullable(),
  expiresAt: instantSchema.nullable(),
  /** Only accounts that manage settings can link or unlink the account. */
  canManage: z.boolean(),
});
export type InstagramConnection = z.infer<typeof instagramConnectionSchema>;

export const instagramConnectSchema = z
  .object({
    accessToken: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._|-]{20,1024}$/),
  })
  .strict();
export type InstagramConnect = z.infer<typeof instagramConnectSchema>;

export const instagramMediaIdSchema = z.string().regex(/^\d{1,40}$/);
export const instagramMediaSchema = z.object({
  id: instagramMediaIdSchema,
  caption: z.string().nullable(),
  kind: z.enum(["image", "album"]),
  /** Short-lived preview on Instagram's CDN. */
  imageUrl: z.url({ protocol: /^https$/ }).nullable(),
  permalink: z.string().nullable(),
  postedAt: instantSchema.nullable(),
});
export type InstagramMedia = z.infer<typeof instagramMediaSchema>;
export const instagramMediaPageSchema = z.object({
  media: z.array(instagramMediaSchema),
  next: z.string().nullable(),
});
export type InstagramMediaPage = z.infer<typeof instagramMediaPageSchema>;
export const instagramMediaQuerySchema = z.object({
  after: z
    .string()
    .regex(/^[A-Za-z0-9_=-]{1,512}$/)
    .optional(),
});

const text = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((value) => !value.includes("\u0000"), "Unsupported null byte");
export const instagramImportSchema = z
  .object({
    mediaId: instagramMediaIdSchema,
    idempotencyKey: idSchema,
    caption: text,
    alt: text,
    serviceId: idSchema.nullable().default(null),
  })
  .strict();
export type InstagramImport = z.infer<typeof instagramImportSchema>;
