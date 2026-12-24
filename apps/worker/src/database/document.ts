// Bun.SQL can wrap a Drizzle-encoded JSON document in one JSONB string.
export function document(value: string) {
  return `CASE WHEN json_type(${value}) = 'text' THEN json_extract(${value}, '$') ELSE ${value} END`;
}
