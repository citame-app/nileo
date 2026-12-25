import { schemaDDL, schemaDigest } from "./generated";
import { upgradePilot, installSettingsTables } from "./upgrade";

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
export const schemaVersion = 5;
const v4Digest = "c1724ab0ddeb92d0cf8b8d7501d44398394dbe17f7d221f510b8d043a25d6a14";
function addCalendarFilters(sql: Sql) {
  sql.exec('ALTER TABLE "user_calendar_preference" ADD COLUMN "filters" TEXT');
}
const v2Digest = "6d0bbe11ab9866764d09061be8b8faeb3e0a48c365985ed652c7c1a2cd88e2ad";
const v3Digest = "5fc83606651e1563d784f9fcb28606f72d9d697f898890cb2946ffeec69430a3";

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
    addCalendarFilters(sql);
    upgradePilot(sql);
  } else if (
    (installed.version === 2 && installed.digest === v2Digest) ||
    (installed.version === 3 && installed.digest === v3Digest)
  ) {
    installSettingsTables(sql, installed.version);
    addCalendarFilters(sql);
  } else if (installed.version === 4 && installed.digest === v4Digest) {
    addCalendarFilters(sql);
  } else {
    throw new Error(`Unsupported Nileo schema version or digest (version ${installed.version})`);
  }
  sql.exec(
    'INSERT INTO "_nileo_schema" (version, digest) VALUES (?, ?)',
    schemaVersion,
    schemaDigest,
  );
}
