import { sql } from "drizzle-orm";
import {
  connectToNamedDatabase,
  type Database,
  DEFAULT_DATABASE_URL,
  NO_DB_TIMEOUTS,
} from "./client";
import { runMigrations } from "./migrate";

export interface TestDatabase {
  db: Database;
  url: string;
  /** Empties every application table; call from `beforeEach`. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * Leaves every table empty and every used identity sequence at its start, like
 * `TRUNCATE ... RESTART IDENTITY CASCADE` over the whole schema. TRUNCATE rewrites the files of
 * all tables and indexes (about 300 ms per test); a test only writes to a handful, so this deletes
 * from those. The lock waits for writers a previous test left in flight, as TRUNCATE does, and the
 * replica role skips foreign keys and the triggers that forbid deleting ledger rows.
 */
const RESET_SQL = `do $reset$
declare
  target record;
  filled boolean;
begin
  execute (
    select 'lock table ' || string_agg(format('%I.%I', schemaname, tablename), ', ' order by tablename)
      || ' in access exclusive mode'
    from pg_tables where schemaname = 'public'
  );
  set local session_replication_role = replica;
  for target in select schemaname, tablename from pg_tables where schemaname = 'public' loop
    execute format('select exists (select 1 from %I.%I)', target.schemaname, target.tablename) into filled;
    if filled then
      execute format('delete from %I.%I', target.schemaname, target.tablename);
    end if;
  end loop;
  for target in
    select s.schemaname, s.sequencename from pg_sequences s
    where s.schemaname = 'public' and s.last_value is not null and exists (
      select 1 from pg_depend d
      where d.objid = format('%I.%I', s.schemaname, s.sequencename)::regclass
        and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass
        and d.deptype in ('a', 'i')
    )
  loop
    execute format('alter sequence %I.%I restart', target.schemaname, target.sequencename);
  end loop;
end
$reset$`;

const TEMPLATE_NAME = "sob_test_template";

/** Brings the template up to date; the caller holds its advisory lock. */
async function migrateTemplate(adminUrl: URL) {
  const templateUrl = new URL(adminUrl.toString());
  templateUrl.pathname = `/${TEMPLATE_NAME}`;
  const admin = await connectToNamedDatabase(adminUrl.toString());
  try {
    const existing = await admin.client`select 1 from pg_database where datname = ${TEMPLATE_NAME}`;
    if (existing.length === 0) await admin.client.unsafe(`create database "${TEMPLATE_NAME}"`);
  } finally {
    await admin.close();
  }
  const template = await connectToNamedDatabase(templateUrl.toString(), NO_DB_TIMEOUTS);
  try {
    await runMigrations(template.db, { allowReviewDatabase: true });
  } finally {
    await template.close();
  }
}

/**
 * Creates (if needed) and migrates a dedicated `sob_test_<suffix>` database on the
 * server pointed to by DATABASE_URL, and returns a handle to it. Suffixes keep
 * packages that run in parallel under Turborepo from truncating each other's data, and each
 * worker of `bun test --parallel` gets databases of its own.
 * New databases are copies of one migrated template: applying every migration takes seconds.
 * Fails loudly when Postgres is unreachable: integration tests never skip silently.
 */
export async function createTestDatabase(suffix: string): Promise<TestDatabase> {
  if (!/^[a-z0-9_]+$/.test(suffix)) throw new Error(`Invalid test database suffix: ${suffix}`);
  const adminUrl = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  const worker = process.env.BUN_TEST_WORKER_ID;
  const testName = worker ? `sob_test_${suffix}_w${worker}` : `sob_test_${suffix}`;
  const testUrl = new URL(adminUrl.toString());
  testUrl.pathname = `/${testName}`;

  try {
    // Waiting for another process to migrate the template can outlast the usual limits.
    const admin = await connectToNamedDatabase(adminUrl.toString(), NO_DB_TIMEOUTS);
    try {
      const existing = await admin.client`select 1 from pg_database where datname = ${testName}`;
      if (existing.length === 0) {
        const session = await admin.client.reserve();
        try {
          // A template cannot be copied while anyone is connected to it.
          await session`select pg_advisory_lock(hashtext(${TEMPLATE_NAME}))`;
          await migrateTemplate(adminUrl);
          await session.unsafe(`create database "${testName}" template "${TEMPLATE_NAME}"`);
        } finally {
          await session`select pg_advisory_unlock(hashtext(${TEMPLATE_NAME}))`;
          session.release();
        }
      }
    } finally {
      await admin.close();
    }
  } catch (error) {
    throw new Error(
      `Integration tests need Postgres at ${adminUrl.host} but it is unreachable ` +
        `(${error instanceof Error ? error.message : String(error)}). ` +
        "Start it with `docker compose up -d --wait postgres` or set DATABASE_URL.",
      { cause: error },
    );
  }

  const { db, close } = await connectToNamedDatabase(testUrl.toString());
  try {
    await runMigrations(db, { allowReviewDatabase: true });
  } catch (error) {
    await close();
    throw error;
  }

  return {
    db,
    url: testUrl.toString(),
    reset: async () => {
      await db.execute(sql.raw(RESET_SQL));
    },
    close: async () => {
      await close();
    },
  };
}
