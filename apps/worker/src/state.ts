import type { TemporaryState } from "../../api/src/auth/secondary-storage";

type Value = string | number | null;
export interface StateSql {
  exec(statement: string, ...args: Value[]): Iterable<Record<string, unknown>>;
}

export function installState(sql: StateSql) {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS _nileo_csv (download TEXT NOT NULL, part INTEGER NOT NULL, expires INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (download, part)) WITHOUT ROWID",
  );
  sql.exec("CREATE INDEX IF NOT EXISTS _nileo_csv_expiry ON _nileo_csv(expires)");
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_state (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER
  )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS _nileo_expiry ON _nileo_state(expires) WHERE expires IS NOT NULL",
  );
}

export function purgeExpired(sql: StateSql, now = Date.now()) {
  sql.exec(
    `DELETE FROM _nileo_csv WHERE (download, part) IN
    (SELECT download, part FROM _nileo_csv WHERE expires <= ? ORDER BY expires LIMIT 32)`,
    now,
  );
  sql.exec(
    `DELETE FROM _nileo_state WHERE rowid IN
    (SELECT rowid FROM _nileo_state WHERE expires <= ? ORDER BY expires LIMIT 500)`,
    now,
  );
}

export function sqliteState(sql: StateSql, now = Date.now): TemporaryState {
  function expiry(ttl: number, start: number) {
    if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new RangeError("Invalid TTL");
    return start + ttl * 1000;
  }
  function value(rows: Iterable<Record<string, unknown>>) {
    for (const row of rows) return String(row.value);
    return null;
  }
  return {
    async ping() {
      sql.exec("SELECT 1 FROM _nileo_state LIMIT 1");
    },
    async get(key) {
      return value(
        sql.exec(
          "SELECT value FROM _nileo_state WHERE key = ? AND (expires IS NULL OR expires > ?)",
          key,
          now(),
        ),
      );
    },
    async getAndDelete(key) {
      const time = now();
      const [row] = sql.exec(
        "DELETE FROM _nileo_state WHERE key = ? RETURNING value, expires",
        key,
      );
      return row && (row.expires === null || Number(row.expires) > time) ? String(row.value) : null;
    },
    async claim(key, ttl) {
      const time = now();
      return (
        value(
          sql.exec(
            `INSERT INTO _nileo_state(key, value, expires) VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = '1', expires = excluded.expires
         WHERE expires <= ? RETURNING value`,
            key,
            expiry(ttl, time),
            time,
          ),
        ) !== null
      );
    },
    async increment(key, ttl) {
      const time = now();
      const count = value(
        sql.exec(
          `INSERT INTO _nileo_state(key, value, expires) VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET
          value = CASE WHEN expires <= ? THEN 1 ELSE value + 1 END,
          expires = CASE WHEN expires <= ? OR expires IS NULL THEN excluded.expires ELSE expires END
         RETURNING value`,
          key,
          expiry(ttl, time),
          time,
          time,
        ),
      );
      if (!count) throw new Error("Missing counter");
      return Number(count);
    },
    async set(key, data, ttl) {
      sql.exec(
        `INSERT INTO _nileo_state(key, value, expires) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires = excluded.expires`,
        key,
        data,
        ttl && ttl > 0 ? expiry(Math.ceil(ttl), now()) : null,
      );
    },
    async delete(key) {
      sql.exec("DELETE FROM _nileo_state WHERE key = ?", key);
    },
  };
}
