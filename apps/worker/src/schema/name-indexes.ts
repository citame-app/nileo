import { lowerExpression } from "./case-fold";
import type { Sql } from "./index";

// SQLite forbids subqueries inside expression indexes. Keep just the folded
// key and its scope in private tables, outside the transfer and Drizzle rows.
const projections = [
  {
    table: "inventory_classification",
    scope: ["kind", "parent_id"],
    indexes: ["inventory_classification_root_name", "inventory_classification_child_name"],
  },
  { table: "inventory_warehouse", scope: [], indexes: ["inventory_warehouse_name_unique"] },
  { table: "resource_pool", scope: ["active"], indexes: ["resource_pool_active_name_unique"] },
] as const;

export const nameIndexNames: readonly string[] = projections.flatMap(({ indexes }) => [...indexes]);

export function nameTable(table: string) {
  return `_nileo_fold_${table}`;
}

function duplicate(index: string) {
  return `RAISE(ABORT, 'UNIQUE constraint failed: index ''${index}''')`;
}

export function nameIndexDDL() {
  return projections.flatMap(({ table, scope, indexes }) => {
    const target = nameTable(table);
    const fields = ["name", ...scope];
    const columns = scope.map((key) => `${key} ${key === "active" ? "INTEGER" : "TEXT"}`);
    const values = [lowerExpression("NEW.name"), ...scope.map((key) => `NEW.${key}`)];
    // Outer OR IGNORE and OR REPLACE also apply inside triggers. Only an
    // existing key owned by this row may be updated.
    const conflict =
      table === "inventory_classification"
        ? `CASE WHEN NEW.parent_id IS NULL THEN ${duplicate(indexes[0])} ELSE ${duplicate(indexes[1])} END`
        : duplicate(indexes[0]);
    const save = `INSERT INTO ${target}(id, ${fields.join(", ")}) VALUES (NEW.id, ${values.join(", ")})
  ON CONFLICT(id) DO UPDATE SET ${fields.map((key) => `${key}=excluded.${key}`).join(", ")}
  ON CONFLICT DO UPDATE SET name = ${conflict}`;
    return [
      `CREATE TABLE IF NOT EXISTS ${target} (
  id TEXT PRIMARY KEY REFERENCES ${table}(id) ON DELETE CASCADE ON UPDATE CASCADE,
  ${["name TEXT NOT NULL", ...columns].join(", ")}
) STRICT`,
      `CREATE TRIGGER IF NOT EXISTS ${target}_insert AFTER INSERT ON ${table} BEGIN
  ${save};
END`,
      `CREATE TRIGGER IF NOT EXISTS ${target}_update AFTER UPDATE OF ${fields.join(", ")} ON ${table} BEGIN
  ${save};
END`,
    ];
  });
}

/** Call inside the transaction that imported rows with triggers disabled. */
export function rebuildNameIndexes(sql: Sql) {
  for (const { table, scope } of projections) {
    const target = nameTable(table);
    sql.exec(`DELETE FROM ${target}`);
    sql.exec(`INSERT INTO ${target} (${["id", "name", ...scope].join(", ")})
      SELECT ${["id", lowerExpression("name"), ...scope].join(", ")} FROM ${table}`);
  }
}
