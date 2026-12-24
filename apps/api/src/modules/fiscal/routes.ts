import { fiscalPlatform, externalCertificate } from "./context";
import { createHash, randomBytes } from "node:crypto";
import { certificateInfo, importCertificate } from "./certificate";
import { requireRole } from "../../auth/policy";
import { supplierPre, supplierSchema } from "./spfe";
import { filterSchema, listPre } from "./spfe";
import { submitPre, downloadPre, downloadSchema } from "./spfe";
import { auditJournal, journal } from "./journal";
import { localConfig } from "./delivery";
import { chainValid } from "./service";
import { exchange, message } from "./exchange";
import { requirePermission } from "../../auth/policy";
import { sql } from "drizzle-orm";
import { fiscalDeclaration } from "./declaration";
import { z } from "zod";
import {
  fiscalInvoiceQuerySchema,
  fiscalRecipientSchema,
  idSchema,
  updateFiscalSettingsSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import { temporaryState } from "../../auth/secondary-storage";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  checkoutInvoices,
  type FiscalDeps,
  exportJournal,
  fiscalActionRequest,
  fiscalRecord,
  fiscalUbl,
  getFiscalSettings,
  issueFullInvoice,
  listInvoices,
  ownCheckoutInvoices,
  updateFiscalSettings,
} from "./service";

const id = (value: string | undefined) => parseOrThrow(idSchema, value);
const fiscalDeps = ({ db, now = () => new Date() }: AppDeps): FiscalDeps => ({ db, now });
const noStore = async (
  c: { header: (k: string, v: string) => void },
  next: () => Promise<void>,
) => {
  c.header("cache-control", "private, no-store");
  await next();
};

/** Mounted at `/admin/fiscal`. */
export function fiscalAdminRoutes(app: AppDeps) {
  const deps = fiscalDeps(app);
  const tickets = temporaryState(app.valkey, app.config.valkeyKeyPrefix);
  const transferKey = (userId: string, ticket: string) =>
    "fiscal-transfer:" +
    createHash("sha256")
      .update(JSON.stringify([app.config.auth.baseURL, userId, ticket]))
      .digest("hex");
  return new Hono<AppEnv>()
    .use("*", noStore)
    .post("/certificate/transfer", async (c) => {
      const owner = c.get("principal");
      requireRole(owner, "owner");
      if (!c.req.header("content-type")?.startsWith("application/json")) return c.body(null, 415);
      if (externalCertificate()) return c.body(null, 409);
      const { ticket } = parseOrThrow(
        z
          .object({
            ticket: z
              .string()
              .regex(/^[A-Za-z0-9_-]{43}$/)
              .optional(),
          })
          .strict(),
        await readJson(c),
      );
      const fingerprint = (await certificateInfo())?.fingerprint ?? null;
      if (ticket) {
        const value = await tickets.getAndDelete(transferKey(owner.userId, ticket));
        if (value !== JSON.stringify(fingerprint)) return c.body(null, 410);
        return c.json({ fingerprint });
      }
      const token = randomBytes(32).toString("base64url");
      await tickets.set(transferKey(owner.userId, token), JSON.stringify(fingerprint), 300);
      return c.json({ ticket: token, seconds: 300 });
    })
    .get("/certificate", async (c) => {
      requireRole(c.get("principal"), "owner");
      return c.json({
        current: await certificateInfo(),
        external: externalCertificate(),
      });
    })
    .post("/certificate", async (c) => {
      requireRole(c.get("principal"), "owner");
      if (fiscalPlatform.getStore()) return c.body(null, 409);
      if (!c.req.header("content-type")?.startsWith("application/json")) return c.body(null, 415);
      const data = parseOrThrow(
        z.object({
          bundle: z.string().max(350000).base64(),
          password: z
            .string()
            .max(1024)
            .regex(/^[^\r\n\0]*$/),
          expected: z.string().max(100).nullable(),
        }),
        await readJson(c),
      );
      return c.json(
        await deps.db.transaction(async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended('certificate-import',0))`,
          );
          return importCertificate(
            Buffer.from(data.bundle, "base64"),
            data.password,
            data.expected,
          );
        }),
      );
    })
    .use("/b2b/*", async (c, next) => {
      requirePermission(c.get("principal"), "manageSettings");
      requirePermission(c.get("principal"), "financialReports");
      await next();
    })
    .post("/b2b/spfe/query", async (c) =>
      c.json(await listPre(deps.db, parseOrThrow(filterSchema, await readJson(c)))),
    )
    .post("/b2b/spfe/download", async (c) =>
      c.json(
        await downloadPre(deps.db, parseOrThrow(downloadSchema, await readJson(c)), deps.now()),
      ),
    )
    .post("/b2b/spfe/:id/supplier", async (c) =>
      c.json(
        await supplierPre(
          deps.db,
          id(c.req.param("id")),
          parseOrThrow(supplierSchema, await readJson(c)),
          deps.now(),
        ),
      ),
    )
    .post("/b2b/spfe/:id/:operation", async (c) => {
      const op = parseOrThrow(z.enum(["validate", "submit"]), c.req.param("operation"));
      return c.json(await submitPre(deps.db, id(c.req.param("id")), op === "validate"));
    })
    .get("/b2b/spfe/:id", async (c) => {
      const mid = id(c.req.param("id"));
      return c.json(
        await deps.db.execute(sql`select * from fiscal_spfe_pre where message_id=${mid}::uuid`),
      );
    })
    .get("/b2b/messages", async (c) => {
      const after = parseOrThrow(z.coerce.number().int().nonnegative(), c.req.query("after") ?? 0);
      return c.json(
        await deps.db.execute(
          sql`select a.*,r.receipt,r.received_at from fiscal_b2b a left join fiscal_b2b_receipt r using(message_id) where seq>${after} order by seq limit 20`,
        ),
      );
    })
    .post("/b2b/incoming", async (c) =>
      c.json(await exchange(deps.db, parseOrThrow(message, await readJson(c)), "in")),
    )
    .post("/b2b/status", async (c) => {
      const m = parseOrThrow(message, await readJson(c));
      if (m.body.state === "invoice") return c.json({ error: "Expected status" }, 400);
      return c.json(await exchange(deps.db, m, "out"));
    })
    .post("/b2b/send/:id", async (c) => {
      const { requestId } = parseOrThrow(z.object({ requestId: idSchema }), await readJson(c));
      const xml = await fiscalUbl(deps, c.get("principal"), id(c.req.param("id")));
      return c.json(
        await exchange(
          deps.db,
          {
            id: requestId,
            date: deps.now().toISOString().slice(0, 10),
            body: { state: "invoice", xml },
          },
          "out",
        ),
      );
    })
    .post("/journal/:action", async (c) => {
      const p = c.get("principal");
      requirePermission(p, "manageSettings");
      requirePermission(p, "financialReports");
      const action = parseOrThrow(z.enum(["audit", "restored"]), c.req.param("action"));
      if (!localConfig()) return c.json({ error: "Local signing disabled" }, 409);
      if (action === "restored") {
        await deps.db.transaction((tx) => journal(tx, "restored", deps.now(), undefined, p.userId));
        return c.json({ recorded: true });
      }
      const valid = await chainValid(deps.db);
      return c.json(await deps.db.transaction((tx) => auditJournal(tx, p.userId, valid)));
    })
    .get("/journal", async (c) =>
      c.json(
        await exportJournal(
          deps,
          c.get("principal"),
          parseOrThrow(
            z.coerce.number().int().nonnegative().max(2147483647),
            c.req.query("after") ?? 0,
          ),
        ),
      ),
    )
    .get("/declaration", async (c) => {
      await getFiscalSettings(deps, c.get("principal"));
      const document = await fiscalDeclaration();
      if (!document) return c.notFound();
      c.header("Content-Type", "application/pdf");
      c.header("Content-Disposition", 'attachment; filename="nileo-declaracion-responsable.pdf"');
      c.header("X-Content-Type-Options", "nosniff");
      return c.body(document.data);
    })
    .get("/settings", async (c) => c.json(await getFiscalSettings(deps, c.get("principal"))))
    .put("/settings", async (c) =>
      c.json(
        await updateFiscalSettings(
          deps,
          c.get("principal"),
          parseOrThrow(updateFiscalSettingsSchema, await readJson(c)),
        ),
      ),
    )
    .post("/invoices/:id/actions", async (c) => {
      const text = z
        .string()
        .trim()
        .min(1)
        .max(500)
        .refine((v) => Array.from(v).every((c) => c.charCodeAt(0) >= 32));
      const input = parseOrThrow(
        z
          .strictObject({
            requestId: idSchema,
            number: text,
            operation: z.enum(["correct", "cancel"]),
            description: text.optional(),
            reason: text,
          })
          .refine((v) => (v.operation === "correct" ? !!v.description : !v.description)),
        await readJson(c),
      );
      return c.json(
        await fiscalActionRequest(deps, c.get("principal"), id(c.req.param("id")), input),
        202,
      );
    })
    .get("/invoices/:id/ubl", async (c) => {
      const invoiceId = id(c.req.param("id"));
      const document = await fiscalUbl(deps, c.get("principal"), invoiceId);
      c.header("Content-Disposition", `attachment; filename="invoice-${invoiceId}.xml"`);
      c.header("Content-Type", "application/xml; charset=utf-8");
      return c.body(document);
    })
    .get("/invoices/:id/record", async (c) => {
      const invoiceId = id(c.req.param("id"));
      const record = await fiscalRecord(deps, c.get("principal"), invoiceId);
      c.header("Content-Disposition", `attachment; filename="fiscal-${invoiceId}.json"`);
      return c.json(record);
    })
    .get("/invoices", async (c) =>
      c.json(
        await listInvoices(
          deps,
          c.get("principal"),
          parseOrThrow(fiscalInvoiceQuerySchema, c.req.query()),
        ),
      ),
    )
    .get("/checkouts/:id", async (c) =>
      c.json(await checkoutInvoices(deps, c.get("principal"), id(c.req.param("id")))),
    )
    .post("/checkouts/:id/full", async (c) =>
      c.json(
        await issueFullInvoice(
          deps,
          c.get("principal"),
          id(c.req.param("id")),
          parseOrThrow(fiscalRecipientSchema, await readJson(c)),
        ),
        201,
      ),
    );
}

/** Mounted at `/me/fiscal`. */
export function fiscalSelfRoutes(app: AppDeps) {
  const deps = fiscalDeps(app);
  return new Hono<AppEnv>()
    .use("*", noStore)
    .get("/checkouts/:id", async (c) =>
      c.json(await ownCheckoutInvoices(deps, c.get("principal"), id(c.req.param("id")))),
    );
}
