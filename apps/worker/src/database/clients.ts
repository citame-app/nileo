// The anchor has no FROM clause. An unqualified "id" emitted by a single-table
// Drizzle selection must refer to the caller, not to the recursive lookup.
function root(id: string) {
  return `(with recursive lineage(member, depth) as (
    select ${id}, 1
    union all
    select p.merged_into_id, depth + 1 from lineage
    join client_profile p on p.id = member
    where p.merged_into_id is not null and depth < 20
  )
  select case when p.merged_into_id is null then p.id
    else json_extract('invalid client identity', '$') end
  from lineage join client_profile p on p.id = member
  where p.merged_into_id is null or depth = 20)`;
}

function members(id: string) {
  return `with recursive members(member, depth) as (
    select ${root(id)}, 1
    union all
    select p.id, depth + 1 from members
    join client_profile p on p.merged_into_id = member where depth < 20
  ) select member as id from members where member is not null`;
}

export function clientIdentities(source: string) {
  return source
    .replace(
      /from client_identity_ids\(scoped\.profile_id\) as identity\(id\) join appointment prior on prior\.client_id = identity\.id where /gi,
      "from appointment prior where prior.client_id in (select client_identity_ids(scoped.profile_id)) and ",
    )
    .replace(/\bselect client_identity_ids\(([\w".$]+)\)(?: as id)?/gi, (_, id) => members(id))
    .replace(/\bclient_root_id\(([\w".$]+)\)/gi, (_, id) => root(id));
}
