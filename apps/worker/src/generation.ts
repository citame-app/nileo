import type { Sql } from "./schema";

function current(sql: Sql) {
  sql.exec(`CREATE TABLE IF NOT EXISTS _nileo_generations (
    generation TEXT PRIMARY KEY, phase TEXT NOT NULL CHECK(phase IN ('pending','active','retired'))
  )`);
  const [row] = sql.exec("SELECT * FROM _nileo_generations WHERE phase <> 'retired' LIMIT 1");
  return row;
}

// Keep the authorized generation after the operator releases the transfer lock.
// The first activation must consume it. A later deployment cannot reuse an old cursor.
export function restoredGeneration(sql: Sql, previous: string, generation: string) {
  current(sql);
  sql.exec("UPDATE _nileo_generations SET phase='retired' WHERE phase <> 'retired'");
  sql.exec("INSERT OR IGNORE INTO _nileo_generations VALUES (?, 'retired')", previous);
  sql.exec("INSERT INTO _nileo_generations VALUES (?, 'pending')", generation);
}

export function activateGeneration(sql: Sql, generation: string) {
  const selected = current(sql);
  if (selected?.generation === generation) {
    if (selected.phase === "pending")
      sql.exec("UPDATE _nileo_generations SET phase='active' WHERE generation=?", generation);
    return;
  }
  if (selected?.phase === "pending" || (selected && generation === "initial"))
    throw new Error("Restore generation required");
  const [old] = sql.exec("SELECT 1 FROM _nileo_generations WHERE generation=?", generation);
  if (old) throw new Error("Generation already retired");
  sql.exec("UPDATE _nileo_generations SET phase='retired' WHERE phase='active'");
  sql.exec("INSERT INTO _nileo_generations VALUES (?, 'active')", generation);
}

export function canExportGeneration(sql: Sql, generation: string) {
  const selected = current(sql);
  return !selected || selected.generation === generation;
}
