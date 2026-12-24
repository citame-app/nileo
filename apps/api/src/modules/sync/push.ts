import { createHash } from "node:crypto";
import {
  type SyncMutation,
  type SyncMutationResult,
  type SyncPushRequest,
  type SyncPushResponse,
  syncMutationSchema,
} from "@sob/contracts";
import { type Database, syncMutation } from "@sob/db";
import { eq, sql } from "drizzle-orm";
import type { Principal } from "../../auth/principal";
import { requirePermission } from "../../auth/policy";
import { validJsonText } from "../../http";
import { normalizeClientPhoto } from "../clients/photo-image";
import { rootLogger } from "../../observability/logger";
import { resolveOperator } from "../desk/service";
import { type ApplyContext, applyMutation, rejectionReason } from "./apply";
import { headSeq } from "./pull";

type StoredRow = typeof syncMutation.$inferSelect;
type Executor = Pick<Database, "select">;

async function readStored(db: Executor, mutationId: string): Promise<StoredRow | undefined> {
  const [row] = await db.select().from(syncMutation).where(eq(syncMutation.mutationId, mutationId));
  return row;
}

function intentHash(mutation: SyncMutation): string {
  const json = JSON.stringify(mutation, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return createHash("sha256").update(json).digest("hex");
}

function toResult(
  row: StoredRow,
  principal: Principal,
  requestHash: string | null,
  replayed: boolean,
): SyncMutationResult {
  // A mutation id is a capability: another user's stored result is never revealed.
  if (
    row.userId !== principal.userId ||
    (row.status === "applied" && (!row.requestHash || row.requestHash !== requestHash))
  ) {
    return {
      mutationId: row.mutationId,
      status: "rejected",
      reason: "invalid",
      message: "This mutation id has already been used",
      replayed: false,
    };
  }
  if (row.status === "applied") {
    return { mutationId: row.mutationId, status: "applied", appliedSeq: row.appliedSeq, replayed };
  }
  const stored = row.result as { reason?: string; message?: string };
  return {
    mutationId: row.mutationId,
    status: "rejected",
    reason: (stored.reason ?? "invalid") as never,
    message: stored.message ?? "Rejected",
    replayed,
  };
}

// A Workers Images subrequest cannot finish behind a Durable Object's write
// gate. Decode after the replay check, before entering the write transaction.
// The service still checks the current operator and records any rejection in
// the same transaction as the mutation receipt.
async function preparePhoto(
  principal: Principal,
  mutation: SyncMutation,
): Promise<ApplyContext["normalizePhoto"]> {
  if (
    mutation.kind !== "product.photo" &&
    mutation.kind !== "inventory.brand_logo" &&
    mutation.kind !== "portfolio.upload"
  )
    return;
  const input = mutation.payload.imageBase64;
  if (!input) return;
  try {
    requirePermission(
      principal,
      mutation.kind === "portfolio.upload" ? "editCatalog" : "writeInventory",
    );
    const photo = await normalizeClientPhoto(input);
    return async (value) => {
      if (value !== input) throw new Error("Prepared photo does not match this mutation");
      return photo;
    };
  } catch (error) {
    return async () => {
      throw error;
    };
  }
}

/**
 * Processes one mutation exactly once per `mutation_id`. The write and its ledger row commit in
 * one transaction; a per-id advisory lock serializes concurrent deliveries of the same id, so the
 * loser finds the winner's stored result. Rejections are stored too, so a replay is answered
 * identically even if the world changed since.
 */
async function processOne(
  ctx: ApplyContext & { db: Database },
  principal: Principal,
  deviceId: string,
  raw: { mutationId: string; kind?: unknown },
  parsed: ReturnType<typeof syncMutationSchema.safeParse>,
  previousAppointmentEditRejected: boolean,
): Promise<SyncMutationResult> {
  const { db } = ctx;
  const id = raw.mutationId;
  const requestHash = parsed.success ? intentHash(parsed.data) : null;
  const existing = await readStored(db, id);
  if (existing) return toResult(existing, principal, requestHash, true);

  const kind = typeof raw.kind === "string" && validJsonText(raw.kind) ? raw.kind : "unknown";
  const entry = { mutationId: id, deviceId, userId: principal.userId, kind };
  const validText = validJsonText(raw);
  const normalizePhoto =
    validText && parsed.success ? await preparePhoto(principal, parsed.data) : undefined;

  const created = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`sob.sync_mutation:${id}`}, 0))`,
    );
    if (await readStored(tx, id)) return false;

    if (!validText || !parsed.success || previousAppointmentEditRejected) {
      const result = !validText
        ? { reason: "invalid", message: "Mutation contains unsupported text" }
        : parsed.success
          ? {
              reason: "conflict",
              message: "Review this edit after an earlier appointment change was rejected",
            }
          : {
              reason: "invalid",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
                .join("; "),
            };
      await tx.insert(syncMutation).values({ ...entry, status: "rejected", result });
      return true;
    }

    try {
      await tx.transaction(async (changes) => {
        await changes.execute(sql`select set_config('sob.mutation_id', ${id}, true)`);
        // Front-desk mode: the change is made as whoever had unlocked the app. If they can no
        // longer act (mode off, PIN removed) it falls back to the device's own account.
        const operator = parsed.data.operatorStaffId
          ? await resolveOperator(changes, principal, parsed.data.operatorStaffId)
          : null;
        await applyMutation(
          changes as unknown as Database,
          operator ?? principal,
          parsed.data,
          normalizePhoto ? { ...ctx, normalizePhoto } : ctx,
        );
        await changes
          .insert(syncMutation)
          .values({ ...entry, requestHash, status: "applied", result: {} });
        // Run deferred constraints while a rejection can still roll back the changes alone.
        // Sync triggers can now fill applied_seq. The outer transaction takes no more write locks.
        await changes.execute(sql`set constraints all immediate`);
      });
    } catch (error) {
      const rejection = rejectionReason(error);
      if (!rejection) throw error;
      await tx.insert(syncMutation).values({ ...entry, status: "rejected", result: rejection });
    }
    return true;
  });

  const stored = await readStored(db, id);
  if (!stored) throw new Error("Mutation ledger row missing after processing");
  return toResult(stored, principal, requestHash, !created);
}

function appointmentBasis(mutation: SyncMutation) {
  switch (mutation.kind) {
    case "appointment.create":
      return { id: mutation.payload.id.toLowerCase(), version: 0 };
    case "appointment.reschedule":
    case "appointment.cancel":
    case "appointment.set_notes":
    case "appointment.set_status":
      return { id: mutation.payload.id.toLowerCase(), version: mutation.payload.version };
    default:
      return undefined;
  }
}

/** Applies a batch in order. A transient failure stops the batch; the rest come back as `retry`. */
export async function pushMutations(
  ctx: ApplyContext & { db: Database },
  principal: Principal,
  request: SyncPushRequest,
): Promise<SyncPushResponse> {
  const results: SyncMutationResult[] = [];
  const rejectedAppointments = new Map<string, number>();
  let failure: string | null = null;
  for (const raw of request.mutations) {
    if (failure !== null) {
      results.push({
        mutationId: raw.mutationId,
        status: "retry",
        message: "Not processed: an earlier mutation in this batch failed; resend it",
      });
      continue;
    }
    try {
      const parsed = syncMutationSchema.safeParse(raw);
      const basis = parsed.success ? appointmentBasis(parsed.data) : undefined;
      const rejectedVersion = basis ? rejectedAppointments.get(basis.id) : undefined;
      const result = await processOne(
        ctx,
        principal,
        request.deviceId,
        raw,
        parsed,
        basis !== undefined && rejectedVersion !== undefined && basis.version > rejectedVersion,
      );
      if (basis && result.status === "rejected")
        rejectedAppointments.set(
          basis.id,
          Math.min(rejectedVersion ?? basis.version, basis.version),
        );
      results.push(result);
    } catch (error) {
      rootLogger.error("sync push: transient failure", { err: error });
      failure = "failed";
      results.push({
        mutationId: raw.mutationId,
        status: "retry",
        message: "Temporary server error; resend with backoff",
      });
    }
  }
  return { results, headSeq: await headSeq(ctx.db) };
}
