import { endGroup, list, unsupported } from "./statement";

// Each stock/cost factor is constrained to 0..999999999. A single product
// fits SQLite INTEGER, while a sum can exceed both 2^53 and 2^63. Accumulate
// two base-10^9 limbs, carry, and return decimal text before crossing the API.
function inventoryValue(units: string, cost: string) {
  const product = `(${units} * ${cost})`;
  const high = `coalesce(sum(${product} / 1000000000), 0)`;
  const low = `coalesce(sum(${product} % 1000000000), 0)`;
  return `coalesce(nullif(ltrim(printf('%d%09d', ${high} + ${low} / 1000000000, ${low} % 1000000000), '0'), ''), '0')`;
}

// SQLite does not expose a lateral subquery's parent in its FROM clause.
// Keep the original filters (including staff, currency and date scopes) and
// correlate scalar amounts or join totals grouped by their parent instead.
function checkoutTotals(source: string) {
  return source
    .replace(
      /left join lateral \(select (sum\("checkout_payment"\."amount_cents"\) filter \(where .*?\)) as "paid", sum\("amount"\) as "refunded" from "checkout_payment" left join lateral \((select sum\("amount_cents"\) as "amount" from "checkout_refund" where .*?)\) "returned" on true where "checkout_payment"\."checkout_id" = "checkout"\."id"\) "tender" on true/gi,
      'left join (select "checkout_payment"."checkout_id" as receipt, $1 as "paid", sum(($2)) as "refunded" from "checkout_payment" group by "checkout_payment"."checkout_id") "tender" on "tender".receipt = "checkout"."id"',
    )
    .replace(
      /a\.amount_adjustment, a\.tax_adjustment (from receipts c .*?) cross join lateral \( select (coalesce\(.*?\)) as amount_adjustment, (coalesce\(.*?\)) as tax_adjustment (from pass_redemption pr where .*?) \) a /gi,
      "(select $2 $4) as amount_adjustment, (select $3 $4) as tax_adjustment $1 ",
    )
    .replace(
      /cross join lateral \( select (sum\(gross\).*? as unknown_products) from checkout_line l cross join lateral \(select (l\.quantity \* l\.unit_amount_cents::bigint) as gross\) value left join lateral \( (select sum\(.*?\) as net from pass_redemption pr where .*?) \) prepaid on true where l\.checkout_id = c\.id \) lines/gi,
      (_, fields: string, gross: string, net: string) => {
        const totals = fields
          .replace(/\bgross\b/g, `(${gross})`)
          .replace("prepaid.net", `(${net})`);
        return `left join (select c.id as receipt, ${totals} from selected c
          left join checkout_line l on l.checkout_id = c.id group by c.id) lines on lines.receipt = c.id`;
      },
    )
    .replace(
      /select family, grouping\(item_id\) = 0 as is_item_row, item_id, name, (.+?) from settled_values group by grouping sets \(\(family\), \(family, item_id, name\)\)/gi,
      "select family, false as is_item_row, null as item_id, null as name, $1 from settled_values group by family union all select family, true, item_id, name, $1 from settled_values group by family, item_id, name",
    )
    .replace(
      /array_position\(array\[([\d$, ]+)\]::text\[\], family\)/gi,
      "(select key from json_each(json_array($1)) where value=family) nulls last",
    );
}

function appointmentSummary(source: string) {
  const match = /cross join lateral \( values \(/i.exec(source);
  if (!match) return source;
  const start = match.index + match[0].indexOf("(");
  const end = endGroup(source, start);
  const alias = " bucket(kind, key, label)";
  if (!source.startsWith(alias, end + 1)) unsupported("lateral values alias");
  const values = list(source.slice(start + "( values ".length, end));
  if (values.length !== 2) unsupported("lateral values shape");
  const rows = values.map((value) => `json_array${value}`);
  return (
    source.slice(0, match.index) +
    `cross join json_each(json_array(${rows.join(",")})) bucket` +
    source.slice(end + 1 + alias.length)
  )
    .replace(/\bbucket\.kind\b/g, "(bucket.value->>0)")
    .replace(/\bbucket\.key\b/g, "(bucket.value->>1)")
    .replace(/\bbucket\.label\b/g, "(bucket.value->>2)")
    .replace(
      /hour\.label as key, hour\.label from scoped a cross join lateral \(select (to_char\(.*?\)) as label\) hour/i,
      "$1 as key, $1 as label from scoped a",
    );
}

export function reports(source: string) {
  return appointmentSummary(checkoutTotals(source))
    .replace(
      /coalesce\(sum\(([\w".]*stock_on_hand"?)::numeric \* ([\w".]*cost_cents"?)\), 0\)::text/gi,
      (_, units, cost) => inventoryValue(units, cost),
    )
    .replace(
      /^(\(select .+?\)) union all (\(select .+?\))( order by .*)$/i,
      "select * from $1 union all select * from $2$3",
    )
    .replace(
      /select distinct on \(a\.id\) (a\.id as appointment_id, s\.campaign_id, client_root_id\(a\.client_id\) as client_id) (from marketing_delivery s .*?) order by a\.id, s\.sent_at desc, s\.id desc/gi,
      "select appointment_id, campaign_id, client_id from (select $1, row_number() over(partition by a.id order by s.sent_at desc, s.id desc) as ranking $2) where ranking = 1",
    )
    .replace(
      /join lateral \( select m\.author, m\.body (from client_message m where .*? order by m\.created_at desc, m\.id desc limit 1) \) last on true/gi,
      "join client_message last on last.id = (select m.id $1)",
    )
    .replace(/left\(last\.body, 140\)/gi, "substr(last.body, 1, 140)")
    .replace(
      /count\(distinct \(([\w.]+\.visit_group_id, case when [\w.]+\.visit_group_id is null then [\w.]+\.id end)\)\)/gi,
      "count(distinct json_array($1))",
    )
    .replace(
      /jsonb_agg\(daily order by date\)/gi,
      `json_group_array(json_object('date', date, 'newClients', "newClients", 'returningClients', "returningClients") order by date)`,
    )
    .replace(
      /jsonb_agg\(by_group order by clients desc, name\)/gi,
      "json_group_array(json_object('clients', clients, 'name', name) order by clients desc, name)",
    )
    .replace(/\bjsonb_build_object\(/gi, "json_object(")
    .replace(/\bjsonb_array_elements\(/gi, "json_each(")
    .replace(/\bb->>/gi, "b.value->>")
    .replace(
      /\bupper\(aps\.currency\) ~ '\^\[A-Z\]\{3\}\$'/gi,
      "upper(aps.currency) glob '[A-Z][A-Z][A-Z]'",
    )
    .replace(
      /array_agg\(s\.identity order by s\.identity\) as service_identities (.*?) cross join lateral \(select (jsonb_build_array\(.+?\))::text as identity\) s/gi,
      "json_group_array($2 order by $2) as service_identities $1",
    )
    .replace(
      /jsonb_build_array\(promotion_reward\.name, promotion_reward\.code\)::text/gi,
      "('[' || json_quote(promotion_reward.name) || ', ' || json_quote(promotion_reward.code) || ']')",
    )
    .replace(/\bjsonb_build_array\(/gi, "json_array(")
    .replace(/\bbool_and\(/gi, "min(")
    .replace(/\bbool_or\(/gi, "max(");
}
