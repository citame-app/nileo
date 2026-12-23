import { schemaDDL, schemaDigest } from "./generated";
import { upgradePilot } from "./upgrade";

export { columnTypes, schemaDDL } from "./generated";
export { lowerExpression } from "./case-fold";
export { nameIndexNames, rebuildNameIndexes } from "./name-indexes";

export interface Sql {
  exec(
    query: string,
    ...params: (string | number | ArrayBuffer | null)[]
  ): Iterable<Record<string, unknown>>;
}

export const previousSchema = {
  version: 1,
  digest: "5118e93f69e090ec7c29193edeb76df7baafc4c5e27a7e88ccae54ece47db4d8",
} as const;
export const schemaVersion = 2;

/** Call inside storage.transactionSync before enabling the business triggers. */
export function installSchema(sql: Sql): void {
  sql.exec("PRAGMA foreign_keys = ON");
  sql.exec(`CREATE TABLE IF NOT EXISTS "_nileo_schema" (
    version INTEGER PRIMARY KEY,
    digest TEXT NOT NULL,
    installed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))
  ) STRICT`);
  const [installed] = sql.exec(
    'SELECT version, digest FROM "_nileo_schema" ORDER BY version DESC LIMIT 1',
  );
  if (installed?.version === schemaVersion && installed.digest === schemaDigest) return;
  if (!installed) {
    for (const statement of schemaDDL) sql.exec(statement);
  } else if (
    installed.version === previousSchema.version &&
    installed.digest === previousSchema.digest
  ) {
    upgradePilot(sql);
  } else {
    throw new Error(`Unsupported Nileo schema version or digest (version ${installed.version})`);
  }
  sql.exec(
    'INSERT INTO "_nileo_schema" (version, digest) VALUES (?, ?)',
    schemaVersion,
    schemaDigest,
  );
}
