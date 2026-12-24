import type { MessagePage, MessageThreads, SendMessage, StaffMessagePage } from "@sob/contracts";
import {
  clientMessage,
  clientMessageRead,
  clientProfile,
  type Database,
  pgErrorCode,
  user,
} from "@sob/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { enqueueAccountEmail } from "../../auth/outbox";
import { requirePermission } from "../../auth/policy";
import type { Principal } from "../../auth/principal";
import type { AppConfig } from "../../config";
import { DomainError } from "../../errors";
import type { Locale } from "../../notifications/templates";
import type { Tx } from "../../tx";

const PAGE = 50;
const THREADS_PAGE = 25;
/** One email per recipient at most every 15 minutes, however many messages arrive. */
const NOTICE_THROTTLE_SECONDS = 15 * 60;

export interface MessageDeps {
  db: Database;
  config: Pick<AppConfig, "notifications">;
  now: () => Date;
  /** Wakes the account email worker after a notice is queued. */
  notifyQueued?: () => void;
}

/** The thread root of a client record, after merges; null when the record is gone. */
async function threadRoot(tx: Database | Tx, clientId: string) {
  const [row] = await tx.execute<{ root: string | null }>(
    sql`select profile.id as root from client_profile profile
        where profile.id = client_root_id(${clientId}::uuid) and profile.deleted_at is null`,
  );
  return row?.root ?? null;
}

function ownRoot(p: Principal) {
  if (p.role !== "client" || !p.clientId)
    throw new DomainError("forbidden", "Only clients have a conversation with the salon");
  return p.clientId;
}

async function page(
  tx: Database | Tx,
  root: string,
  viewer: "client" | "staff",
  before?: string,
): Promise<MessagePage> {
  const cursor = before
    ? sql`and (m.created_at, m.id) < (select created_at, id from client_message where id = ${before}::uuid)`
    : sql``;
  const rows = await tx.execute<{
    id: string;
    author: "client" | "staff";
    staff_name: string | null;
    body: string;
    created_at: Date | string;
  }>(sql`
    select m.id, m.author, coalesce(sp.display_name, u.name) as staff_name, m.body, m.created_at
    from client_message m
    left join "user" u on m.author = 'staff' and u.id = m.author_user_id
    left join staff_profile sp on sp.user_id = u.id and sp.deleted_at is null
    where client_root_id(m.client_id) = ${root}::uuid ${cursor}
    order by m.created_at desc, m.id desc
    limit ${PAGE + 1}`);
  const other = viewer === "client" ? "staff" : "client";
  const [read] = await tx
    .select()
    .from(clientMessageRead)
    .where(eq(clientMessageRead.clientId, root));
  const since = viewer === "client" ? read?.clientReadAt : read?.staffReadAt;
  const [unread] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from client_message m
    where client_root_id(m.client_id) = ${root}::uuid and m.author = ${other}
      ${since ? sql`and m.created_at > ${since.toISOString()}::timestamptz` : sql``}`);
  const list = [...rows].slice(0, PAGE).reverse();
  return {
    messages: list.map((row) => ({
      id: row.id,
      author: row.author,
      staffName: row.author === "staff" ? (row.staff_name ?? null) : null,
      body: row.body,
      createdAt: new Date(row.created_at).toISOString(),
    })),
    hasEarlier: rows.length > PAGE,
    unread: Number(unread?.n ?? 0),
  };
}

async function markRead(tx: Database | Tx, root: string, side: "client" | "staff", at: Date) {
  const column = side === "client" ? { clientReadAt: at } : { staffReadAt: at };
  await tx
    .insert(clientMessageRead)
    .values({ clientId: root, ...column })
    .onConflictDoUpdate({ target: clientMessageRead.clientId, set: column });
}

async function insert(
  tx: Tx,
  root: string,
  p: Principal,
  author: "client" | "staff",
  input: SendMessage,
  now: Date,
) {
  try {
    const [row] = await tx
      .insert(clientMessage)
      .values({
        clientId: root,
        author,
        authorUserId: p.userId,
        body: input.body,
        idempotencyKey: input.idempotencyKey,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: clientMessage.id });
    return Boolean(row);
  } catch (error) {
    if (pgErrorCode(error) === "23505") return false;
    throw error;
  }
}

const locale = (value: string | null | undefined, fallback: Locale): Locale =>
  value?.toLowerCase().startsWith("es")
    ? "es-ES"
    : value?.toLowerCase().startsWith("en")
      ? "en"
      : fallback;

async function notice(
  tx: Tx,
  deps: MessageDeps,
  to: string,
  url: string,
  lang: Locale,
  key: string,
) {
  return enqueueAccountEmail(
    tx,
    deps.config.notifications.signingSecret,
    {
      kind: "new_message",
      to,
      url,
      locale: lang,
      expiresInMinutes: 7 * 24 * 60,
      idempotencyKey: key,
    },
    { now: deps.now(), throttleSeconds: NOTICE_THROTTLE_SECONDS },
  );
}

/* Client side ------------------------------------------------------------------------------ */

export async function clientMessages(deps: MessageDeps, p: Principal, before?: string) {
  const root = await threadRoot(deps.db, ownRoot(p));
  if (!root) throw new DomainError("not_found", "Client record not found");
  return page(deps.db, root, "client", before);
}

export async function clientReadMessages(deps: MessageDeps, p: Principal) {
  const root = await threadRoot(deps.db, ownRoot(p));
  if (!root) throw new DomainError("not_found", "Client record not found");
  await markRead(deps.db, root, "client", deps.now());
  return page(deps.db, root, "client");
}

export async function clientSendMessage(deps: MessageDeps, p: Principal, input: SendMessage) {
  const own = ownRoot(p);
  const now = deps.now();
  let queued = false;
  const result = await deps.db.transaction(async (tx) => {
    const root = await threadRoot(tx, own);
    if (!root) throw new DomainError("not_found", "Client record not found");
    const created = await insert(tx, root, p, "client", input, now);
    await markRead(tx, root, "client", now);
    if (created) {
      // Owners hear about new client messages; the email carries no message text.
      const owners = await tx
        .select({ email: user.email, id: user.id })
        .from(user)
        .where(and(eq(user.role, "owner"), eq(user.emailVerified, true)));
      const base = deps.config.notifications.publicUrl;
      for (const owner of owners) {
        const status = await notice(
          tx,
          deps,
          owner.email,
          `${base}/admin/messages?client=${root}`,
          deps.config.notifications.defaultLocale,
          `message:${input.idempotencyKey}:${owner.id}`,
        );
        queued ||= status === "queued";
      }
    }
    return page(tx, root, "client");
  });
  if (queued) deps.notifyQueued?.();
  return result;
}

/* Salon side ------------------------------------------------------------------------------- */

export async function messageThreads(
  deps: MessageDeps,
  p: Principal,
  query: { page: number; unread?: "1" },
): Promise<MessageThreads> {
  requirePermission(p, "clients");
  const threads = sql`
    with roots as (
      select client_root_id(m.client_id) as root, max(m.created_at) as last_at
      from client_message m group by 1
    ), unread as (
      select r.root, count(m.id)::int as unread
      from roots r
      left join client_message_read mr on mr.client_id = r.root
      left join client_message m on client_root_id(m.client_id) = r.root and m.author = 'client'
        and (mr.staff_read_at is null or m.created_at > mr.staff_read_at)
      group by r.root
    )
    select r.root as client_id, profile.name as client_name, r.last_at, u.unread,
      last.author as last_author, left(last.body, 140) as preview
    from roots r
    join unread u on u.root = r.root
    join client_profile profile on profile.id = r.root and profile.deleted_at is null
    join lateral (
      select m.author, m.body from client_message m
      where client_root_id(m.client_id) = r.root order by m.created_at desc, m.id desc limit 1
    ) last on true`;
  const [counts] = await deps.db.execute<{ total: number; unread_threads: number }>(sql`
    select count(*)::int as total, (count(*) filter (where unread > 0))::int as unread_threads
    from (${threads}) t ${query.unread ? sql`where unread > 0` : sql``}`);
  const total = Number(counts?.total ?? 0);
  const current = Math.min(query.page, Math.max(1, Math.ceil(total / THREADS_PAGE)));
  const rows = await deps.db.execute<{
    client_id: string;
    client_name: string;
    last_at: Date | string;
    unread: number;
    last_author: "client" | "staff";
    preview: string;
  }>(sql`
    select * from (${threads}) t ${query.unread ? sql`where unread > 0` : sql``}
    order by (unread > 0) desc, last_at desc, client_id
    limit ${THREADS_PAGE} offset ${(current - 1) * THREADS_PAGE}`);
  const [all] = await deps.db.execute<{ n: number }>(
    sql`select (count(*) filter (where unread > 0))::int as n from (${threads}) t`,
  );
  return {
    threads: [...rows].map((row) => ({
      clientId: row.client_id,
      clientName: row.client_name,
      lastAuthor: row.last_author,
      preview: row.preview,
      lastAt: new Date(row.last_at).toISOString(),
      unread: Number(row.unread),
    })),
    total,
    page: current,
    pageSize: THREADS_PAGE,
    unreadThreads: Number(all?.n ?? 0),
  };
}

async function staffRoot(db: Database | Tx, p: Principal, clientId: string) {
  requirePermission(p, "clients");
  const root = await threadRoot(db, clientId);
  if (!root) throw new DomainError("not_found", "Client not found");
  return root;
}

/** A page of the thread for the team, with the name of the client record it belongs to. */
async function staffPage(
  tx: Database | Tx,
  root: string,
  before?: string,
): Promise<StaffMessagePage> {
  const result = await page(tx, root, "staff", before);
  const [profile] = await tx
    .select({ name: clientProfile.name })
    .from(clientProfile)
    .where(eq(clientProfile.id, root));
  return { ...result, clientName: profile?.name ?? "" };
}

export async function staffMessages(
  deps: MessageDeps,
  p: Principal,
  clientId: string,
  before?: string,
) {
  return staffPage(deps.db, await staffRoot(deps.db, p, clientId), before);
}

export async function staffReadMessages(deps: MessageDeps, p: Principal, clientId: string) {
  const root = await staffRoot(deps.db, p, clientId);
  await markRead(deps.db, root, "staff", deps.now());
  return staffPage(deps.db, root);
}

export async function staffSendMessage(
  deps: MessageDeps,
  p: Principal,
  clientId: string,
  input: SendMessage,
) {
  requirePermission(p, "editClients");
  const now = deps.now();
  let queued = false;
  const result = await deps.db.transaction(async (tx) => {
    const root = await staffRoot(tx, p, clientId);
    const created = await insert(tx, root, p, "staff", input, now);
    await markRead(tx, root, "staff", now);
    if (created) {
      // The client hears about the answer at the address of their account, or of their record.
      const [target] = await tx
        .select({
          email: sql<string | null>`coalesce(${user.email}, ${clientProfile.email})`,
          locale: clientProfile.locale,
        })
        .from(clientProfile)
        .leftJoin(user, eq(user.id, clientProfile.userId))
        .where(and(eq(clientProfile.id, root), isNull(clientProfile.deletedAt)));
      if (target?.email) {
        const status = await notice(
          tx,
          deps,
          target.email,
          `${deps.config.notifications.publicUrl}/account/messages`,
          locale(target.locale, deps.config.notifications.defaultLocale),
          `message:${input.idempotencyKey}:${root}`,
        );
        queued = status === "queued";
      }
    }
    return staffPage(tx, root);
  });
  if (queued) deps.notifyQueued?.();
  return result;
}
