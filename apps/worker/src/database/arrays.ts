import { parameter, unsupported } from "./statement";
import type { Value } from "./storage";

function uuidList(value: Value | undefined) {
  if (typeof value !== "string" || !/^\{(?:[\da-f-]+(?:,[\da-f-]+)*)?\}$/i.test(value))
    unsupported("UUID array");
  return value === "{}" ? [] : value.slice(1, -1).toLowerCase().split(",");
}

function uuidElements(elements: string, params: Value[]) {
  return Array.from(elements.matchAll(/\$(\d+)/g), ([, index]) => {
    const id = params[Number(index) - 1];
    if (id === null) return null;
    if (typeof id !== "string") unsupported("UUID array element");
    return id.toLowerCase();
  });
}

export function arrays(source: string, params: Value[]) {
  // An add-on applies to the most recent non-add-on preceding it in the cart.
  // json_each.key starts at zero; only relative order matters here.
  return source
    .replace(
      /left join lateral \( select b\.id,b\.parent_service_id,b\.currency from unnest\(([\w".]+)\) with ordinality prior\(id,pos\) join service b on b\.id=prior\.id where prior\.pos<requested\.pos and b\.catalog_kind<>(\S+) order by prior\.pos desc limit 1 \) base on true/gi,
      "left join service base on base.id = (select b.id from json_each($1) prior join service b on b.id=prior.value where prior.key<requested.key and b.catalog_kind<>$2 order by prior.key desc limit 1)",
    )
    .replace(
      /unnest\(([\w".]+)\) (?:with ordinality )?requested\(id(?:,pos)?\)/gi,
      "json_each($1) requested",
    )
    .replace(/\brequested\.id\b/gi, "requested.value")
    .replace(
      /(?:lateral )?unnest\(([\w".]+)\) as client_tag\(name\)/gi,
      "json_each($1) as client_tag",
    )
    .replace(/\bclient_tag\.name\b/g, "client_tag.value")
    .replace(/\$(\d+)::uuid\[\]/gi, (_, index) =>
      parameter(params, JSON.stringify(uuidList(params[Number(index) - 1]))),
    )
    .replace(
      /(?:\(((?:\$\d+[, ]*)*)\)|\barray\[((?:\$\d+[, ]*)*)\])::uuid\[\]/gi,
      (_, tuple, array) => parameter(params, JSON.stringify(uuidElements(tuple ?? array, params))),
    )
    .replace(/=\s*any\(([\w".$]+)\)/gi, " in (select value from json_each($1))")
    .replace(
      /c\.tags && array\[([\d$, ]+)\]::text\[\]/gi,
      "exists (select 1 from json_each(c.tags) tag where tag.value in ($1))",
    )
    .replace(/\barray\[([^[\]]*)\](?:::(?:uuid|text)\[\])?/gi, "json_array($1)")
    .replace(
      /\(array_agg\((id order by [\w, ]+)\)\)\[1\]/gi,
      "json_extract(json_group_array($1), '$[0]')",
    )
    .replace(/\barray_agg\(/gi, "json_group_array(")
    .replace(
      /\barray\(select aps\.name from appointment_service aps where (.*?) order by aps\.position, aps\.id\)/gi,
      "(select json_group_array(aps.name order by aps.position, aps.id) from appointment_service aps where $1)",
    )
    .replace(
      /\barray\(select distinct (.*?) from json_each\(([\w".]+)\) as client_tag where (.*?) order by 1\)/gi,
      "(select json_group_array(tag) from (select distinct $1 as tag from json_each($2) as client_tag where $3 order by 1))",
    )
    .replace(/\bjsonb_array_length\(/gi, "json_array_length(")
    .replace(
      /jsonb_to_recordset\((\$\d+)::text::jsonb\) as next\(id uuid, position integer\)/gi,
      "(select value->>'id' as id, value->>'position' as position from json_each($1)) as next",
    );
}
