import {
  canViewBusinessOverview,
  permissionsFor,
  reportClientRankingQuerySchema,
  reportOutcomesQuerySchema,
  reportQuerySchema,
  reportStaffWorkQuerySchema,
  reportSummaryQuerySchema,
  reportTrendQuerySchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import { authorizeClientAccess, authorizeReportQuery, requirePermission } from "../../auth/policy";
import type { AppEnv, Principal } from "../../auth/principal";
import { parseOrThrow } from "../../http";
import { reportClientsAtRisk } from "./at-risk";
import { reportClientRanking, reportClientRankingCsv } from "./client-ranking";
import { reportClients } from "./clients";
import { reportDiscounts, reportFiscal, reportStaffMethods, reportTips } from "./finance";
import { reportOutcomes, reportOutcomesCsv } from "./outcomes";
import { reportReceivables } from "./receivables";
import { reportSummary } from "./service";
import { reportStaffWork } from "./staff-work";
import { reportTrend } from "./trend";

const noStore = { "Cache-Control": "private, no-store" } as const;

/** Financial reports cover the whole salon unless a professional is chosen. */
function financialQuery(principal: Principal, raw: Record<string, string | undefined>) {
  requirePermission(principal, "financialReports");
  return authorizeReportQuery(principal, parseOrThrow(reportQuerySchema, raw));
}

/** Reporting, mounted at `/admin/reports` behind `requireAuth`. */
export function reportRoutes({ db, now = () => new Date() }: AppDeps) {
  return new Hono<AppEnv>()
    .get("/summary", async (c) => {
      const { businessOverview, ...query } = parseOrThrow(reportSummaryQuerySchema, c.req.query());
      const principal = c.get("principal");
      const scoped = authorizeReportQuery(principal, query);
      const access = permissionsFor(principal.role, principal.accessPreset);
      const summary = await reportSummary(
        db,
        scoped,
        businessOverview === "1" && canViewBusinessOverview(access),
      );
      c.header("Cache-Control", "private, no-store");
      return c.json({
        ...summary,
        canReportClients: access.financialReports,
      });
    })
    .get("/trend", async (c) => {
      const principal = c.get("principal");
      const query = parseOrThrow(reportTrendQuerySchema, c.req.query());
      const scoped = authorizeReportQuery(principal, {
        from: "2000-01-01",
        to: "2000-01-01",
        staffId: query.staffId,
      });
      const money = permissionsFor(principal.role, principal.accessPreset).financialReports;
      return c.json(
        await reportTrend(db, { ...query, staffId: scoped.staffId }, money, now()),
        200,
        noStore,
      );
    })
    .get("/fiscal", async (c) => {
      const query = financialQuery(c.get("principal"), c.req.query());
      return c.json(await reportFiscal(db, query), 200, noStore);
    })
    .get("/tips", async (c) => {
      const query = financialQuery(c.get("principal"), c.req.query());
      return c.json(await reportTips(db, query), 200, noStore);
    })
    .get("/staff-methods", async (c) => {
      const query = financialQuery(c.get("principal"), c.req.query());
      return c.json(await reportStaffMethods(db, query), 200, noStore);
    })
    .get("/discounts", async (c) => {
      const query = financialQuery(c.get("principal"), c.req.query());
      return c.json(await reportDiscounts(db, query), 200, noStore);
    })
    .get("/receivables", async (c) => {
      const principal = c.get("principal");
      const query = financialQuery(principal, c.req.query());
      authorizeClientAccess(principal);
      requirePermission(principal, "commerce");
      return c.json(await reportReceivables(db, query, principal, now()), 200, noStore);
    })
    .get("/clients-at-risk", async (c) => {
      const principal = c.get("principal");
      requirePermission(principal, "financialReports");
      authorizeClientAccess(principal);
      return c.json(await reportClientsAtRisk(db, now()), 200, noStore);
    })
    .get("/staff-work", async (c) => {
      const query = parseOrThrow(reportStaffWorkQuerySchema, c.req.query());
      const scoped = authorizeReportQuery(c.get("principal"), query);
      return c.json(
        await reportStaffWork(db, { ...scoped, staffId: scoped.staffId ?? query.staffId }, now()),
        200,
        { "Cache-Control": "private, no-store" },
      );
    })
    .get("/clients", async (c) => {
      const principal = c.get("principal");
      requirePermission(principal, "financialReports");
      authorizeClientAccess(principal);
      const query = parseOrThrow(reportQuerySchema, c.req.query());
      const scoped = authorizeReportQuery(principal, query);
      return c.json(await reportClients(db, scoped), 200, { "Cache-Control": "private, no-store" });
    })
    .get("/client-ranking", async (c) => {
      const principal = c.get("principal");
      requirePermission(principal, "financialReports");
      authorizeClientAccess(principal);
      const query = parseOrThrow(reportClientRankingQuerySchema, c.req.query());
      const scoped = authorizeReportQuery(principal, query);
      return c.json(await reportClientRanking(db, { ...query, ...scoped }), 200, {
        "Cache-Control": "private, no-store",
      });
    })
    .on(["GET", "HEAD"], "/client-ranking/export", async (c) => {
      const principal = c.get("principal");
      requirePermission(principal, "financialReports");
      authorizeClientAccess(principal);
      const query = parseOrThrow(reportClientRankingQuerySchema, c.req.query());
      const scoped = authorizeReportQuery(principal, query);
      return reportClientRankingCsv(db, { ...query, ...scoped }, c.req.method === "HEAD");
    })
    .get("/outcomes", async (c) => {
      const query = parseOrThrow(reportOutcomesQuerySchema, c.req.query());
      const principal = c.get("principal");
      const scoped = authorizeReportQuery(principal, query);
      authorizeClientAccess(principal);
      c.header("Cache-Control", "private, no-store");
      return c.json(await reportOutcomes(db, { ...query, ...scoped }));
    })
    .on(["GET", "HEAD"], "/outcomes/export", async (c) => {
      const query = parseOrThrow(reportOutcomesQuerySchema, c.req.query());
      const principal = c.get("principal");
      const scoped = authorizeReportQuery(principal, query);
      authorizeClientAccess(principal);
      return reportOutcomesCsv(db, { ...query, ...scoped }, c.req.method === "HEAD");
    });
}
