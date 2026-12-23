import { parameter, unsupported } from "./statement";
import type { Value, WorkerSql } from "./storage";

function stringParam(params: Value[], id: string) {
  const value = params[Number(id) - 1];
  if (typeof value !== "string") unsupported("timestamp or timezone parameter");
  return value;
}

// PostgreSQL exports keep six fractional digits, while native writes use
// milliseconds. Normalize both sides of paginated timestamp keys so an
// imported .123001Z compares after .123Z and equivalent instants tie on ID.
function microseconds(field: string) {
  return `(substr(${field},1,19)||'.'||substr(rtrim(substr(${field},21,6),'Z')||'000000',1,6)||'Z')`;
}

function cursorTimes(source: string) {
  if (
    !source.includes("HH24:MI:SS.US") &&
    !source.includes('"retail_product"."updated_at"') &&
    !source.includes('"stock_movement"."created_at"')
  )
    return source;
  return source
    .replace(
      /to_char\(([\w".]+) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'\)/gi,
      (_, field) => microseconds(field),
    )
    .replace(
      /\(([\w".]+), ([\w".]+)\) < \((\$\d+)::timestamptz, (\$\d+)::uuid\)/gi,
      (_, field, id, key, cursor) =>
        `(${microseconds(field)}, ${id}) < (${microseconds(key)}, ${cursor}::uuid)`,
    )
    .replace(
      /order by (a\.starts_at|"retail_product"\."updated_at"|"stock_movement"\."created_at") desc, /gi,
      (_, field) => `order by ${microseconds(field)} desc, `,
    );
}

// A report can cross several DST changes. Derive a compact offset schedule for
// the stored instants, then apply it to each row inside GROUP BY and filters.
function offsets(sql: WorkerSql, zone: string, field: string) {
  const column = field.replaceAll('"', "").split(".").at(-1);
  const target =
    column === "started_at"
      ? ["staff_time_entry", "started_at"]
      : column === "created_at"
        ? ["checkout", "created_at"]
        : column === "starts_at" || column === "last_at"
          ? ["appointment", "starts_at"]
          : unsupported("timezone column");
  const [table, time] = target;
  const [bounds] = sql
    .exec(`select (select min(${time}) from ${table}), (select max(${time}) from ${table})`)
    .raw();
  const first = bounds?.[0];
  const last = bounds?.[1];
  if (typeof first !== "string" || typeof last !== "string") return { "": 0 };
  const max = Temporal.Instant.from(last).epochMilliseconds;
  let start = Temporal.Instant.from(first).toZonedDateTimeISO(zone);
  const schedule: Record<string, number> = { "": start.offsetNanoseconds / 1e9 };
  for (;;) {
    const next = start.getTimeZoneTransition("next");
    if (!next || next.epochMilliseconds > max) break;
    schedule[next.toInstant().toString().slice(0, 19)] = next.offsetNanoseconds / 1e9;
    start = next;
  }
  return schedule;
}

export function dates(source: string, params: Value[], sql: WorkerSql, now: string) {
  const zones = new Map<string, string>();
  let timestampParam: string | undefined;
  const timestamp = () => (timestampParam ??= parameter(params, now));
  const local = (field: string, zoneIndex: string, format: string) => {
    const zone = stringParam(params, zoneIndex);
    const key = `${field}:${zone}`;
    let modifier = zones.get(key);
    const timestamp = `substr(${field},1,19)`;
    if (!modifier) {
      const schedule = offsets(sql, zone, field);
      if (Object.keys(schedule).length === 1)
        modifier = parameter(params, `${schedule[""]} seconds`);
      else {
        const offsetsJson = parameter(params, JSON.stringify(schedule));
        modifier = `(select value || ' seconds' from json_each(${offsetsJson})
          where key <= ${timestamp} order by key desc limit 1)`;
      }
      zones.set(key, modifier);
    }
    return `strftime('${format}', ${timestamp}, ${modifier})`;
  };
  return cursorTimes(source)
    .replace(
      /\(\$(\d+)::timestamptz at time zone coalesce\(\(select ["\w.]+ from "?salon_settings"? limit 1\), 'Europe\/Madrid'\)\)::date(?:::text)?/gi,
      (_, index) => {
        const [settings] = sql.exec("select timezone from salon_settings limit 1").raw();
        const zone = String(settings?.[0] ?? "Europe/Madrid");
        return parameter(
          params,
          Temporal.Instant.from(stringParam(params, index))
            .toZonedDateTimeISO(zone)
            .toPlainDate()
            .toString(),
        );
      },
    )
    .replace(/\(([\w".]+) at time zone \$(\d+)\)::date/gi, (_, field, index) =>
      local(field, index, "%Y-%m-%d"),
    )
    .replace(
      /to_char\(([\w".]+) at time zone \$(\d+), '(YYYY-MM|HH24:00)'\)/gi,
      (_, field, index, format) => local(field, index, format === "YYYY-MM" ? "%Y-%m" : "%H:00"),
    )
    .replace(
      /to_char\(date_trunc\(\$(\d+), timezone\(\$(\d+), ([\w".]+)\)\), 'YYYY-MM-DD'\)/gi,
      (_, group, index, field) => {
        const period = stringParam(params, group);
        if (period !== "month" && period !== "day") unsupported("checkout grouping period");
        return local(field, index, period === "month" ? "%Y-%m-01" : "%Y-%m-%d");
      },
    )
    .replace(/\$(\d+)::timestamptz - interval '3 months'/gi, (_, id) => {
      const date = Temporal.Instant.from(stringParam(params, id)).toZonedDateTimeISO("UTC");
      return parameter(
        params,
        date.subtract({ months: 3 }).toInstant().toString({ smallestUnit: "millisecond" }),
      );
    })
    .replace(/\bnow\(\)\s*([+-])\s*interval '(\d+) years?'/gi, (_, sign, count) => {
      const date = Temporal.Instant.from(now).toZonedDateTimeISO("UTC");
      return parameter(
        params,
        date
          .add({ years: Number(sign + count) })
          .toInstant()
          .toString({ smallestUnit: "millisecond" }),
      );
    })
    .replace(/\bextract\(epoch from clock_timestamp\(\)\)/gi, "unixepoch('now','subsec')")
    .replace(
      /\bextract\(epoch from ([\w".]+) - ([\w".]+)\)/gi,
      "(round(unixepoch($1,'subsec')*1000)-round(unixepoch($2,'subsec')*1000))/1000.0",
    )
    .replace(
      /\b(now|clock_timestamp)\(\)\s*([+-])\s*(?:(\$\d+)\s*\*\s*)?interval '(\d+) (minutes?|days?|seconds?)'/gi,
      (_, name, sign, multiplier, amount, unit) =>
        `strftime('%Y-%m-%dT%H:%M:%fZ',${name === "now" ? timestamp() : "'now'"},(${sign}${amount}*${multiplier ?? 1}) || ' ${unit}')`,
    )
    .replace(/\bnow\(\)/gi, timestamp)
    .replace(/\bclock_timestamp\(\)/gi, "strftime('%Y-%m-%dT%H:%M:%fZ','now')")
    .replace(
      /([\w".$]+)(?:::timestamptz)?\s*([+-])\s*interval '(\d+) (minutes?|days?|seconds?)'/gi,
      "strftime('%Y-%m-%dT%H:%M:%fZ', $1, '$2$3 $4')",
    )
    .replace(
      /([\w".]+) \+ make_interval\(days => (\$\d+)\)/gi,
      "strftime('%Y-%m-%dT%H:%M:%fZ', $1, $2 || ' days')",
    )
    .replace(/(\$\d+)::date \+ (\$\d+)/gi, "date($1, $2 || ' days')")
    .replace(
      /\(max\(v\.day\) - min\(v\.day\)\)::numeric/gi,
      "(julianday(max(v.day))-julianday(min(v.day)))",
    )
    .replace(
      /\((\$\d+)::date - max\(v\.day\)\)::int/gi,
      "cast(julianday($1)-julianday(max(v.day)) as integer)",
    )
    .replace(
      /tstzrange\(([\w".]+),\s*([\w".]+),\s*'\[\)'\) && tstzrange\(([\w".]+),\s*([\w".]+),\s*'\[\)'\)/gi,
      "($1 < $4 and $3 < $2)",
    );
}
