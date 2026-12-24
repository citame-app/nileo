import { z } from "zod";
import { idempotencyKeySchema } from "./commerce";
import { idSchema, instantSchema, localDateSchema } from "./common";
import { giftCardCodeSchema } from "./gift-card-code";
import { INTEGRATION_KEY_PREFIX, integrationScopeSchema } from "./integrations";
import { reportQuerySchema, statusCountsSchema } from "./reports";

/**
 * Centres of the same chain run their own installation, with their own invoicing, catalogue and
 * staff. Each one can add the others with a read-only key and see their figures side by side.
 */
export const CHAIN_MAX_CENTRES = 10;
export const CHAIN_TOP_SERVICES = 5;

const count = z.number().int().min(0);
const rate = z.number().min(0).max(1).nullable();

/** The dates of a chain report; each centre reads them in its own timezone. */
export const chainQuerySchema = reportQuerySchema;
export type ChainQuery = z.infer<typeof chainQuerySchema>;

/** What a centre shares with the rest of its chain: totals only, never people. */
export const chainCentreSummarySchema = z.object({
  salon: z.string(),
  timezone: z.string(),
  from: localDateSchema,
  to: localDateSchema,
  appointments: count,
  byStatus: statusCountsSchema,
  /** Known prices of completed services, in euro cents. */
  revenueCents: count,
  /** Collections minus refunds, in euro cents. */
  netCollectedCents: z.number().int(),
  visitingClients: count,
  noShowRate: rate,
  occupancyRate: rate,
  lowStockProducts: count,
  topServices: z
    .array(z.object({ name: z.string(), count, revenueCents: count }))
    .max(CHAIN_TOP_SERVICES),
});
export type ChainCentreSummary = z.infer<typeof chainCentreSummarySchema>;

export const chainCentreInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().min(1).max(300),
  apiKey: z.string().trim().startsWith(INTEGRATION_KEY_PREFIX).max(200),
});
export type ChainCentreInput = z.infer<typeof chainCentreInputSchema>;

/** `not_shared`: the other centre's key does not include what was asked for. */
export const chainCentreErrorSchema = z.enum(["unreachable", "rejected", "invalid", "not_shared"]);
export type ChainCentreError = z.infer<typeof chainCentreErrorSchema>;

export const chainCentreSchema = z.object({
  id: idSchema,
  name: z.string(),
  url: z.string(),
  keyPrefix: z.string(),
  /** What the other centre lets this one do, as it last reported. */
  scopes: z.array(integrationScopeSchema),
  address: z.string().nullable(),
  showInBooking: z.boolean(),
  createdAt: instantSchema,
  lastSeenAt: instantSchema.nullable(),
  lastError: chainCentreErrorSchema.nullable(),
});
export type ChainCentre = z.infer<typeof chainCentreSchema>;
export const chainCentreListSchema = z.object({ centres: z.array(chainCentreSchema) });
export type ChainCentreList = z.infer<typeof chainCentreListSchema>;

export const chainOverviewRowSchema = z.object({
  /** Null for the centre the report is read from. */
  centreId: idSchema.nullable(),
  name: z.string(),
  url: z.string().nullable(),
  summary: chainCentreSummarySchema.nullable(),
  error: chainCentreErrorSchema.nullable(),
});
export type ChainOverviewRow = z.infer<typeof chainOverviewRowSchema>;

export const chainOverviewSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  centres: z.array(chainOverviewRowSchema),
  /** Sums of the centres that answered. */
  totals: z.object({
    centres: count,
    appointments: count,
    byStatus: statusCountsSchema,
    revenueCents: count,
    netCollectedCents: z.number().int(),
    visitingClients: count,
    noShowRate: rate,
    lowStockProducts: count,
  }),
});
export type ChainOverview = z.infer<typeof chainOverviewSchema>;

export const chainCentreUpdateSchema = z.object({ showInBooking: z.boolean() });
export type ChainCentreUpdate = z.infer<typeof chainCentreUpdateSchema>;

/** A centre introduces itself to another one holding its key. */
export const chainHelloSchema = z.object({
  version: z.literal(1),
  salon: z.string(),
  address: z.string().nullable(),
  /** The chain permissions of the key used. */
  scopes: z.array(z.string()),
});
export type ChainHello = z.infer<typeof chainHelloSchema>;

/** The other centres the public booking page offers. */
export const publicChainSchema = z.object({
  centres: z.array(
    z.object({ name: z.string(), address: z.string().nullable(), bookingUrl: z.string() }),
  ),
});
export type PublicChain = z.infer<typeof publicChainSchema>;

/** Asks another centre to let this centre's owner in, matched by email. */
export const chainSignInRequestSchema = z.object({ email: z.email().max(254) });
/** A one-time pass, valid for a minute, posted by the browser to `enterUrl`. */
export const chainSignInTicketSchema = z.object({
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export const chainSignInSchema = chainSignInTicketSchema.extend({ enterUrl: z.url() });
export type ChainSignIn = z.infer<typeof chainSignInSchema>;

export const CHAIN_STAFF_BUSY_LIMIT = 5000;
export const chainStaffBusyQuerySchema = z.object({
  email: z.email().max(254),
  from: instantSchema,
  to: instantSchema,
});
/** When a professional is busy in this centre: times only, never who with or what for. */
export const chainStaffBusySchema = z.object({
  busy: z
    .array(z.object({ startsAt: instantSchema, endsAt: instantSchema }))
    .max(CHAIN_STAFF_BUSY_LIMIT),
});
export type ChainStaffBusy = z.infer<typeof chainStaffBusySchema>;

/* Stock sent between centres ---------------------------------------------------------------- */

export const CHAIN_SHIPMENT_MAX_LINES = 100;
const units = z.number().int().min(1).max(999_999);

export const chainShipmentInputSchema = z.object({
  centreId: idSchema,
  lines: z
    .array(z.object({ productId: idSchema, quantity: units }))
    .min(1)
    .max(CHAIN_SHIPMENT_MAX_LINES)
    .refine(
      (lines) => new Set(lines.map((line) => line.productId)).size === lines.length,
      "Each product once",
    ),
  note: z.string().trim().max(300).nullable().optional(),
  /** Generated once per form, so a repeated submit does not send twice. */
  idempotencyKey: idSchema,
});
export type ChainShipmentInput = z.infer<typeof chainShipmentInputSchema>;

export const chainShipmentStatusSchema = z.enum([
  "pending",
  "sending",
  "delivered",
  "failed",
  "cancelled",
]);
export const chainShipmentSchema = z.object({
  id: idSchema,
  centreId: idSchema.nullable(),
  centreName: z.string(),
  status: chainShipmentStatusSchema,
  lines: z.array(
    z.object({ productId: idSchema, sku: z.string(), name: z.string(), quantity: units }),
  ),
  note: z.string().nullable(),
  attempts: z.number().int().min(0),
  /**
   * Why the last delivery did not go through: retrying, unreachable, refused, invalid, left_chain,
   * or unknown_products:<names> when the other centre lacks some products.
   */
  lastError: z.string().nullable(),
  createdAt: instantSchema,
  deliveredAt: instantSchema.nullable(),
  cancelledAt: instantSchema.nullable(),
});
export type ChainShipment = z.infer<typeof chainShipmentSchema>;
export const chainShipmentListSchema = z.object({
  shipments: z.array(chainShipmentSchema),
  /** Centres whose key accepts stock. */
  centres: z.array(z.object({ id: idSchema, name: z.string() })),
  canManage: z.boolean(),
});
export type ChainShipmentList = z.infer<typeof chainShipmentListSchema>;

/** What the receiving centre gets: products are matched there by SKU, then barcode. */
export const chainArrivalInputSchema = z.object({
  shipmentId: idSchema,
  from: z.string().trim().min(1).max(120),
  lines: z
    .array(
      z.object({
        sku: z.string().trim().min(1).max(64),
        barcode: z.string().trim().max(64).nullable(),
        name: z.string().trim().min(1).max(200),
        quantity: units,
        unitCostCents: z.number().int().min(0).nullable(),
      }),
    )
    .min(1)
    .max(CHAIN_SHIPMENT_MAX_LINES),
});
export type ChainArrivalInput = z.infer<typeof chainArrivalInputSchema>;
export const chainArrivalSchema = z.object({
  id: idSchema,
  shipmentId: idSchema,
  receivedAt: instantSchema,
});
export type ChainArrival = z.infer<typeof chainArrivalSchema>;
export const chainArrivalDecisionSchema = z.union([
  chainArrivalSchema,
  z.object({ shipmentId: idSchema, cancelled: z.literal(true) }),
]);

/* Clients shared across the chain ------------------------------------------------------------ */

export const CHAIN_CLIENT_MATCHES = 5;
export const chainClientLookupSchema = z
  .object({
    phone: z.string().trim().min(6).max(32).optional(),
    email: z.email().max(254).optional(),
  })
  .refine((value) => value.phone || value.email, "Give a phone or an email");
export type ChainClientLookup = z.infer<typeof chainClientLookupSchema>;

/** What a centre tells the rest of the chain about a client: contact, visits and balances. */
export const chainClientSchema = z.object({
  ref: idSchema,
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  birthday: z
    .object({ month: z.number().int(), day: z.number().int(), year: z.number().int().nullish() })
    .nullable(),
  visits: count,
  lastVisit: localDateSchema.nullable(),
  upcoming: z.array(z.object({ startsAt: instantSchema, services: z.array(z.string()) })).max(5),
  history: z
    .array(z.object({ date: localDateSchema, services: z.array(z.string()), staff: z.string() }))
    .max(10),
  passes: z
    .array(
      z.object({
        /** The pass period, to spend one of its uses from another centre. */
        ref: idSchema.optional(),
        name: z.string(),
        availableUses: count,
        endsAt: instantSchema.nullable(),
      }),
    )
    .max(20),
  points: z.number().int(),
  /** What the points are worth in this centre, in cents; absent when loyalty is off. */
  pointsValueCents: count.optional(),
});
export type ChainClient = z.infer<typeof chainClientSchema>;
export const chainClientMatchesSchema = z.object({
  clients: z.array(chainClientSchema).max(CHAIN_CLIENT_MATCHES),
});

export const chainClientSearchSchema = z.object({
  centres: z.array(
    z.object({
      centreId: idSchema,
      centreName: z.string(),
      clients: z.array(chainClientSchema),
      error: chainCentreErrorSchema.nullable(),
    }),
  ),
});
export type ChainClientSearch = z.infer<typeof chainClientSearchSchema>;

/** Copies a client of another centre into this one, with the id the form generated. */
export const chainClientImportSchema = z.object({
  centreId: idSchema,
  ref: idSchema,
  id: idSchema,
});
export type ChainClientImport = z.infer<typeof chainClientImportSchema>;

/** The other centres this one may ask about a client. */
export const chainClientCentresSchema = z.object({
  centres: z.array(z.object({ id: idSchema, name: z.string() })),
});
export type ChainClientCentres = z.infer<typeof chainClientCentresSchema>;

/* Spending a balance of another centre ------------------------------------------------------- */

const cents = z.number().int().min(1).max(999_999_999);
export const chainRedeemKindSchema = z.enum(["gift_card", "pass", "points"]);
export type ChainRedeemKind = z.infer<typeof chainRedeemKindSchema>;

const redeemTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("gift_card"), code: giftCardCodeSchema }),
  z.object({ kind: z.literal("pass"), clientRef: idSchema, passRef: idSchema }),
  z.object({ kind: z.literal("points"), clientRef: idSchema }),
]);

/** Sent by the centre taking the payment to the centre that issued the balance. */
export const chainRedemptionRequestSchema = z.intersection(
  redeemTarget,
  z.object({
    id: idSchema,
    amountCents: cents,
    from: z.object({ name: z.string().trim().min(1).max(120), url: z.url().max(200) }),
  }),
);
export type ChainRedemptionRequest = z.infer<typeof chainRedemptionRequestSchema>;

/** What the issuing centre took: never more than asked, and less when the balance is lower. */
export const chainRedemptionSchema = z.object({
  id: idSchema,
  valueCents: cents,
  label: z.string().max(120),
});
export type ChainRedemption = z.infer<typeof chainRedemptionSchema>;
export const chainReversalRequestSchema = z.object({
  from: z.object({ name: z.string().trim().min(1).max(120), url: z.url().max(200) }),
});
export const chainReversalSchema = z.object({ id: idSchema, status: z.literal("reversed") });

/** A payment in this centre with a balance of another one. */
export const chainPaymentInputSchema = z.intersection(
  redeemTarget,
  z.object({
    checkoutId: idSchema,
    centreId: idSchema,
    amountCents: cents,
    idempotencyKey: idempotencyKeySchema,
  }),
);
export type ChainPaymentInput = z.infer<typeof chainPaymentInputSchema>;

export const chainPaymentStatusSchema = z.enum([
  "pending",
  "redeemed",
  "failed",
  "reversing",
  "reversed",
]);
export const chainPaymentSchema = z.object({
  id: idSchema,
  centreId: idSchema.nullable(),
  centreName: z.string(),
  checkoutId: idSchema,
  paymentId: idSchema.nullable(),
  kind: chainRedeemKindSchema,
  label: z.string(),
  requestedCents: cents,
  valueCents: z.number().int().min(0).nullable(),
  status: chainPaymentStatusSchema,
  lastError: z.string().nullable(),
  createdAt: instantSchema,
});
export type ChainPayment = z.infer<typeof chainPaymentSchema>;

/** The centres whose balances can be spent here; empty outside a chain. */
export const chainRedeemCentresSchema = chainClientCentresSchema;

/** What the centres owe each other for balances spent outside the centre that sold them. */
export const chainSettlementSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  timezone: z.string(),
  centres: z.array(
    z.object({
      centreId: idSchema.nullable(),
      name: z.string(),
      /** Balances of that centre spent here: it owes this centre. */
      owedToUsCents: count,
      owedToUsCount: count,
      /** Balances of this centre spent there: this centre owes it. */
      owedByUsCents: count,
      owedByUsCount: count,
      netCents: z.number().int(),
    }),
  ),
  totals: z.object({ owedToUsCents: count, owedByUsCents: count, netCents: z.number().int() }),
  /** Refunds here still waiting for the other centre to give the balance back. */
  reversing: count,
});
export type ChainSettlement = z.infer<typeof chainSettlementSchema>;
