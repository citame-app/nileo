import { schemaDDL, schemaDigest } from "./generated";

export { columnTypes, schemaDDL } from "./generated";

export interface Sql {
  exec(
    query: string,
    ...params: (string | number | ArrayBuffer | null)[]
  ): Iterable<Record<string, unknown>>;
}

export const schemaVersion = 1;

/** Call inside storage.transactionSync before enabling the business triggers. */
export function installSchema(sql: Sql): void {
  sql.exec("PRAGMA foreign_keys = ON");
  sql.exec(`CREATE TABLE IF NOT EXISTS "_nileo_schema" (
    version INTEGER PRIMARY KEY,
    digest TEXT NOT NULL,
    installed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ) STRICT`);
  const [installed] = sql.exec(
    'SELECT version, digest FROM "_nileo_schema" ORDER BY version DESC LIMIT 1',
  );
  if (installed) {
    if (installed.version !== schemaVersion || installed.digest !== schemaDigest) {
      throw new Error(`Unsupported Nileo schema version or digest (version ${installed.version})`);
    }
    return;
  }

  for (const statement of schemaDDL) sql.exec(statement);
  sql.exec(
    'INSERT INTO "_nileo_schema" (version, digest) VALUES (?, ?)',
    schemaVersion,
    schemaDigest,
  );
}
