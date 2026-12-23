import { document } from "../database/document";
import { owners } from "./reservations";
import { check, instant, type Sql } from "./sql";

const calendars = {
  staff: {
    table: "staff_profile",
    capacity: "max_concurrent",
    imported: 6,
    constraint: "appointment_no_overlap",
  },
  resource: {
    table: "resource_pool",
    capacity: "capacity",
    imported: 20,
    constraint: "resource_reservation_no_overlap",
  },
};
type Calendar = keyof typeof calendars;

// Unlike typed columns, imported JSON can contain a UTC offset. Convert the
// whole seconds to UTC separately so SQLite cannot round away microseconds.
function sourceInstant(key: string) {
  const value = `json_extract(original, '$.${key}')`;
  const zone = `CASE WHEN substr(${value}, -1) = 'Z' THEN 'Z' ELSE substr(${value}, -6) END`;
  const fraction = `substr(${value}, 21, max(0, length(${value}) - 20 - length(${zone})))`;
  return `CASE WHEN julianday(${value}) IS NOT NULL THEN
      strftime('%Y-%m-%dT%H:%M:%S', substr(${value}, 1, 19) || ${zone})
      || substr(${fraction} || '000000', 1, 6) END`;
}

function checkSource(sql: Sql, kind: Calendar) {
  const { imported } = calendars[kind];
  const field = `a.source_${kind}_window`;
  const source = `CASE WHEN json_valid(${field}) THEN ${document(field)} END`;
  check(
    sql,
    `WITH exceptional AS (
      SELECT r.*, ${source} AS original
      FROM _nileo_checks q JOIN ${kind}_reservation r ON r.id = q.id
      LEFT JOIN appointment a ON a.id = r.appointment_id AND a.visit_group_id IS NOT NULL
      WHERE q.kind = '${kind}' AND r.unit_index >= ${imported}
    ) SELECT 1 FROM exceptional
    WHERE CASE WHEN json_valid(original) THEN
      json_extract(original, '$.${kind}Id') IS NOT ${kind}_id
      OR ${sourceInstant("startsAt")} IS NOT ${instant("starts_at")}
      OR ${sourceInstant("endsAt")} IS NOT ${instant("ends_at")}
      ${kind === "resource" ? "OR service_position <> 0 OR offset_minutes <> 0" : ""}
    ELSE 1 END`,
    `${kind === "staff" ? "Staff" : "Resource"} exception requires its frozen source window`,
  );
}

function checkUnits(sql: Sql, kind: Calendar) {
  const { constraint } = calendars[kind];
  check(
    sql,
    `SELECT 1 FROM _nileo_checks q JOIN ${kind}_reservation r ON r.id = q.id
    JOIN ${kind}_reservation other
      ON other.${kind}_id = r.${kind}_id AND other.unit_index = r.unit_index
    WHERE q.kind = '${kind}' AND r.active AND other.active AND other.id <> r.id
      AND ${instant("other.ends_at")} > ${instant("r.starts_at")}
      AND ${instant("other.starts_at")} < ${instant("r.ends_at")}`,
    "Overlapping reservations",
    constraint,
  );
}

// Imported visits may overlap each other. A regular unit can join them only
// while total occupancy is within capacity. Sum starts and ends at the same
// instant together so adjacent half-open intervals never overlap.
function checkCapacity(sql: Sql, kind: Calendar) {
  const { table, capacity, imported, constraint } = calendars[kind];
  const staff = kind === "staff";
  const effective = instant("p.capacity_effective_at");
  const start = instant("r.starts_at");
  const end = instant("r.ends_at");
  const ranges = `SELECT p.id AS calendar, p.${capacity} AS capacity,
      ${staff ? `max(${start}, ${effective})` : start} AS first,
      ${end} AS last, r.unit_index
    FROM _nileo_checks q JOIN ${kind}_reservation r ON r.id = q.id
    JOIN ${table} p ON p.id = r.${kind}_id
    WHERE q.kind = '${kind}' AND r.active ${staff ? `AND ${end} > ${effective}` : ""}
    ${
      staff
        ? `UNION ALL SELECT p.id, p.max_concurrent, ${effective}, 'infinity', NULL
      FROM _nileo_checks q JOIN staff_profile p ON p.id = q.id WHERE q.kind = 'policy'`
        : ""
    }`;

  if (staff) {
    check(
      sql,
      `WITH ranges AS (${ranges})
      SELECT 1 FROM ranges w
      WHERE (w.unit_index >= w.capacity AND w.unit_index < ${imported}) OR
        (w.unit_index IS NULL AND EXISTS (
          SELECT 1 FROM staff_reservation r WHERE r.staff_id = w.calendar AND r.active
            AND r.unit_index >= w.capacity AND r.unit_index < ${imported} AND ${end} > w.first
        ))`,
      "Professional capacity exceeded",
      constraint,
    );
  }

  check(
    sql,
    `WITH ranges AS (${ranges}),
    mixed AS MATERIALIZED (
      SELECT DISTINCT calendar, capacity, first, last FROM ranges w WHERE EXISTS (
        SELECT 1 FROM ${kind}_reservation r
        WHERE r.${kind}_id = w.calendar AND r.active AND r.unit_index >= ${imported}
          AND ${start} < w.last AND ${end} > w.first
      )
    ), occupied AS MATERIALIZED (
      SELECT w.*, max(${start}, w.first) AS begins, min(${end}, w.last) AS finishes,
        r.unit_index < ${imported} AS regular
      FROM mixed w CROSS JOIN ${kind}_reservation r
      WHERE r.${kind}_id = w.calendar AND r.active AND ${start} < w.last AND ${end} > w.first
    ), events AS (
      SELECT calendar, capacity, first, last, begins AS moment, 1 AS delta, regular FROM occupied
      UNION ALL
      SELECT calendar, capacity, first, last, finishes, -1, -regular FROM occupied
    ), occupancy AS (
      SELECT capacity, sum(delta) OVER timeline AS total, sum(regular) OVER timeline AS regular_count
      FROM events WINDOW timeline AS (
        PARTITION BY calendar, first, last ORDER BY moment RANGE UNBOUNDED PRECEDING
      )
    )
    SELECT 1 FROM occupancy WHERE total > capacity AND regular_count > 0`,
    "Reservation capacity exceeded",
    constraint,
  );
}

export function checkReservations(sql: Sql, kinds: ReadonlySet<string>) {
  for (const { id, table } of owners) {
    if (!kinds.has(id)) continue;
    check(
      sql,
      `SELECT 1 FROM _nileo_checks q JOIN ${table} o ON o.id = q.id
      WHERE q.kind = '${id}' AND coalesce(json_array_length(${document("o.work_windows")}), 1)
        <> (SELECT count(*) FROM staff_reservation WHERE ${id} = q.id)`,
      "Professional work reservations cannot be removed independently",
    );
  }
  for (const kind of ["staff", "resource"] as const) {
    if (kinds.has(kind)) {
      checkSource(sql, kind);
      checkUnits(sql, kind);
      checkCapacity(sql, kind);
    } else if (kind === "staff" && kinds.has("policy")) {
      checkCapacity(sql, kind);
    }
  }
}
