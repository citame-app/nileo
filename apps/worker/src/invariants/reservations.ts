import { changed, changedJson, mark, rejectIf, type Sql, trigger, uuid } from "./sql";

// Restores can include PostgreSQL microseconds. SQLite's datetime functions round
// to milliseconds, so shift only whole minutes and retain the original seconds.
function shift(base: string, minutes: string) {
  return `(strftime('%Y-%m-%dT%H:%M:', substr(${base}, 1, 16) || ':00Z',
    printf('%+d minutes', ${minutes})) || substr(${base}, 18))`;
}

export function instant(time: string) {
  return `(substr(${time}, 1, 19) || substr(rtrim(substr(${time}, 21), 'Z') || '000000', 1, 6))`;
}

export function document(value: string) {
  return `CASE WHEN json_type(${value}) = 'text' THEN json_extract(${value}, '$') ELSE ${value} END`;
}

export const owners = [
  {
    table: "appointment",
    id: "appointment_id",
    active: "status <> 'cancelled' AND deleted_at IS NULL",
    status: ["status", "deleted_at"],
    travel: "travel_minutes",
    overbooked: "overbooked",
  },
  {
    table: "waitlist_offer",
    id: "offer_id",
    active: "state = 'offered'",
    status: ["state"],
    travel: "0",
    overbooked: "0",
  },
] as const;
type Owner = (typeof owners)[number];

function installWindows(sql: Sql) {
  const sources = owners.map(
    ({ table, id, active, travel, overbooked }) =>
      `SELECT '${id}' AS owner, id, staff_id, starts_at, ends_at, (${active}) AS active,
       ${travel} AS travel, ${overbooked} AS overbooked, ${document("work_windows")} AS plan
     FROM ${table}`,
  );
  sql.exec(`CREATE VIEW IF NOT EXISTS _nileo_owner AS ${sources.join(" UNION ALL ")}`);
  sql.exec(`CREATE VIEW IF NOT EXISTS _nileo_work AS
    SELECT owner, id, staff_id, active AND NOT overbooked AS active,
      position, offset_minutes, end_offset_minutes,
      ${shift("starts_at", "offset_minutes - CASE WHEN position = 0 THEN travel ELSE 0 END")} AS starts_at,
      CASE WHEN end_offset_minutes IS NULL THEN ${shift("ends_at", "travel")}
        ELSE ${shift("starts_at", "end_offset_minutes + CASE WHEN last THEN travel ELSE 0 END")}
      END AS ends_at
    FROM (
      SELECT o.*, w.key AS position, w.key = json_array_length(o.plan) - 1 AS last,
        CAST(json_extract(w.value, '$.offsetMinutes') AS INTEGER) AS offset_minutes,
        CAST(json_extract(w.value, '$.endOffsetMinutes') AS INTEGER) AS end_offset_minutes
      FROM _nileo_owner o, json_each(coalesce(o.plan, '[{"offsetMinutes":0}]')) w
    )`);
}

function invalidMinutes(field: string) {
  const value = `json_extract(w.value, '$.${field}')`;
  return `(coalesce(json_type(w.value, '$.${field}'), '') NOT IN ('integer', 'text')
    OR length(${value}) = 0 OR ${value} GLOB '*[^0-9]*' OR CAST(${value} AS INTEGER) > 100000)`;
}

function validatePlan() {
  const plan = document("NEW.work_windows");
  const start = "CAST(json_extract(w.value, '$.offsetMinutes') AS INTEGER)";
  const end = "CAST(json_extract(w.value, '$.endOffsetMinutes') AS INTEGER)";
  const previous = `CAST(json_extract(${plan}, '$[' || (w.key - 1) || '].endOffsetMinutes') AS INTEGER)`;
  return `${rejectIf(
    "NEW.work_windows IS NOT NULL AND NOT json_valid(NEW.work_windows)",
    "Invalid frozen professional work plan",
  )};
    ${rejectIf(
      `NEW.work_windows IS NOT NULL AND NOT json_valid(${plan})`,
      "Invalid frozen professional work plan",
    )};
    ${rejectIf(
      `NEW.work_windows IS NOT NULL AND
      (json_type(${plan}) <> 'array' OR json_array_length(${plan}) NOT BETWEEN 1 AND 48)`,
      "Invalid frozen professional work plan",
    )};
    ${rejectIf(
      `EXISTS (SELECT 1 FROM json_each(${plan}) w WHERE w.type <> 'object')`,
      "Invalid professional work-window offsets",
    )};
    ${rejectIf(
      `EXISTS (SELECT 1 FROM json_each(${plan}) w
      WHERE ${invalidMinutes("offsetMinutes")} OR ${invalidMinutes("endOffsetMinutes")}
        OR ${end} <= ${start}
        OR CASE WHEN w.key = 0 THEN ${start} <> 0 ELSE ${start} < ${previous} END
        OR (w.key = json_array_length(${plan}) - 1 AND
          ${instant(shift("NEW.starts_at", end))} IS NOT ${instant("NEW.ends_at")})
    )`,
      "Invalid ordered professional work windows",
    )}`;
}

function installOwner(sql: Sql, owner: Owner) {
  const { table, id, status } = owner;
  const appointment = table === "appointment";
  const moving = ["staff_id", "starts_at", "ends_at", ...(appointment ? ["travel_minutes"] : [])];
  const fields = [...moving, ...status, "work_windows", ...(appointment ? ["overbooked"] : [])];
  const moved = `(${changed("staff_id", ...(appointment ? ["travel_minutes"] : []))}
    OR ${instant("OLD.starts_at")} IS NOT ${instant("NEW.starts_at")}
    OR ${instant("OLD.ends_at")} IS NOT ${instant("NEW.ends_at")})`;
  const event = `AFTER UPDATE OF ${fields.join(", ")}`;
  const staffActive = appointment
    ? "NEW.status <> 'cancelled' AND NEW.deleted_at IS NULL AND NOT NEW.overbooked"
    : "NEW.state = 'offered'";
  const resourceActive = appointment
    ? "NEW.status <> 'cancelled' AND NEW.deleted_at IS NULL"
    : "NEW.state = 'offered'";

  trigger(
    sql,
    `${table}_frozen_plan`,
    table,
    "BEFORE UPDATE OF work_windows",
    rejectIf(changedJson("work_windows"), "Booked professional work plans are immutable"),
  );
  const rebuild = `${validatePlan()};
    DELETE FROM staff_reservation WHERE ${id} = NEW.id;
    INSERT INTO staff_reservation(id, staff_id, ${id}, position, unit_index, offset_minutes,
      end_offset_minutes, starts_at, ends_at, active)
    SELECT ${uuid}, NEW.staff_id, NEW.id, w.position, coalesce((
      SELECT unit FROM (SELECT value AS unit FROM json_each('[0,1,2,3,4,5]'))
      WHERE unit < (SELECT max_concurrent FROM staff_profile WHERE id = NEW.staff_id)
        AND NOT EXISTS (
          SELECT 1 FROM staff_reservation r
          WHERE r.staff_id = NEW.staff_id AND r.unit_index = unit AND r.active
            AND ${instant("r.starts_at")} < ${instant("w.ends_at")}
            AND ${instant("r.ends_at")} > ${instant("w.starts_at")}
        )
      ORDER BY unit LIMIT 1
    ), 0), w.offset_minutes, w.end_offset_minutes, w.starts_at, w.ends_at, w.active
    FROM _nileo_work w WHERE w.owner = '${id}' AND w.id = NEW.id ORDER BY w.position`;
  trigger(sql, `${table}_book`, table, "AFTER INSERT", rebuild);
  trigger(sql, `${table}_move`, table, event, rebuild, moved);
  trigger(
    sql,
    `${table}_staff_status`,
    table,
    event,
    `UPDATE staff_reservation SET active = ${staffActive} AND NOT released WHERE ${id} = NEW.id`,
    `NOT ${moved}`,
  );

  const resourceFields = ["starts_at", "ends_at", ...status];
  trigger(
    sql,
    `${table}_resources`,
    table,
    `AFTER UPDATE OF ${resourceFields.join(", ")}`,
    `UPDATE resource_reservation
     SET starts_at = ${shift("NEW.starts_at", "offset_minutes")},
         ends_at = ${shift("NEW.starts_at", "end_offset_minutes")},
         active = ${resourceActive} AND NOT released
     WHERE ${id} = NEW.id`,
    changed(...resourceFields),
  );
}

const ownerMatch = `o.owner = CASE WHEN NEW.appointment_id IS NOT NULL THEN 'appointment_id' ELSE 'offer_id' END
  AND o.id = coalesce(NEW.appointment_id, NEW.offer_id)`;

function installAlignment(sql: Sql) {
  trigger(
    sql,
    "staff_identity",
    "staff_reservation",
    "BEFORE UPDATE",
    rejectIf(
      changed("appointment_id", "offer_id", "position"),
      "Professional reservation identity is immutable",
    ),
  );

  for (const event of ["INSERT", "UPDATE"]) {
    trigger(
      sql,
      `staff_align_${event}`,
      "staff_reservation",
      `AFTER ${event}`,
      `${rejectIf(
        `NOT EXISTS (SELECT 1 FROM _nileo_owner o WHERE ${ownerMatch})`,
        "Professional reservation owner not found",
        "23503",
      )};
      ${rejectIf(
        `NOT EXISTS (SELECT 1 FROM _nileo_work o WHERE ${ownerMatch} AND o.position = NEW.position)`,
        "Invalid work-window position",
      )};
       UPDATE staff_reservation SET staff_id = o.staff_id, offset_minutes = o.offset_minutes,
         end_offset_minutes = o.end_offset_minutes, starts_at = o.starts_at, ends_at = o.ends_at,
         active = o.active AND NOT NEW.released
       FROM _nileo_work o WHERE staff_reservation.id = NEW.id AND ${ownerMatch} AND o.position = NEW.position
         AND (NEW.staff_id, NEW.offset_minutes, NEW.end_offset_minutes, NEW.starts_at, NEW.ends_at, NEW.active)
           IS NOT (o.staff_id, o.offset_minutes, o.end_offset_minutes, o.starts_at, o.ends_at, o.active AND NOT NEW.released);
       ${mark("staff", "NEW.id")}`,
    );

    const start = shift("o.starts_at", "NEW.offset_minutes");
    const end = shift("o.starts_at", "NEW.end_offset_minutes");
    trigger(
      sql,
      `resource_align_${event}`,
      "resource_reservation",
      `AFTER ${event}`,
      `${rejectIf(
        `NOT EXISTS (SELECT 1 FROM _nileo_owner o WHERE ${ownerMatch})`,
        "Resource reservation owner not found",
        "23503",
      )};
       ${rejectIf(
         `EXISTS (SELECT 1 FROM _nileo_owner o WHERE ${ownerMatch}
         AND (${instant(start)} < ${instant("o.starts_at")} OR ${instant(end)} > ${instant("o.ends_at")}))`,
         "Resource reservation exceeds owner window",
       )};
       UPDATE resource_reservation SET starts_at = ${start}, ends_at = ${end},
         active = o.active AND NOT NEW.released
       FROM _nileo_owner o WHERE resource_reservation.id = NEW.id AND ${ownerMatch}
         AND (NEW.starts_at, NEW.ends_at, NEW.active)
           IS NOT (${start}, ${end}, o.active AND NOT NEW.released);
       ${mark("resource", "NEW.id")}`,
    );
  }

  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const row = event === "DELETE" ? "OLD" : "NEW";
    trigger(
      sql,
      `work_complete_${event}`,
      "staff_reservation",
      `AFTER ${event}`,
      `INSERT INTO _nileo_checks(kind, id)
       VALUES (CASE WHEN ${row}.appointment_id IS NOT NULL THEN 'appointment_id' ELSE 'offer_id' END,
         coalesce(${row}.appointment_id, ${row}.offer_id)) ON CONFLICT DO NOTHING`,
    );
  }
}

export function installReservations(sql: Sql) {
  installWindows(sql);
  for (const owner of owners) installOwner(sql, owner);
  installAlignment(sql);
  trigger(sql, "staff_capacity_policy", "staff_profile", "AFTER UPDATE", mark("policy", "NEW.id"));

  for (const kind of ["staff", "resource"]) {
    const field = `source_${kind}_window`;
    trigger(
      sql,
      `retain_${field}`,
      "appointment",
      `BEFORE UPDATE OF ${field}, visit_group_id`,
      rejectIf(
        `${changedJson(field)} OR (OLD.${field} IS NOT NULL AND ${changed("visit_group_id")})`,
        `Imported ${kind} windows are immutable`,
      ),
    );
    sql.exec(`CREATE INDEX IF NOT EXISTS _nileo_${kind}_unit_end
      ON ${kind}_reservation(${kind}_id, unit_index, ${instant("ends_at")}) WHERE active`);
  }

  for (const event of ["INSERT", "UPDATE"]) {
    trigger(
      sql,
      `time_entry_${event}`,
      "staff_time_entry",
      `BEFORE ${event}`,
      rejectIf(
        `EXISTS (SELECT 1 FROM staff_time_entry t WHERE t.staff_id = NEW.staff_id
        AND t.id <> ${event === "INSERT" ? "NEW.id" : "OLD.id"}
        AND (NEW.ended_at IS NULL OR ${instant("t.started_at")} < ${instant("NEW.ended_at")})
        AND (t.ended_at IS NULL OR ${instant("t.ended_at")} > ${instant("NEW.started_at")}))`,
        "staff_time_entry_no_overlap",
        "23P01",
      ),
    );
  }
}
