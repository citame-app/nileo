// The SKU CHECK uses only scalar functions, as required by SQLite.
const upper = "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞĀĂĄĆČĎĐĒĖĘĚĞĢİĶŁŃŇŐŒŘŚŞŠŢŤŮŰŸŹŻŽȘȚẞ";
const prefix = "replace(".repeat(upper.length);
export const lowerPairs = Array.from(upper, (c) => [c, c === "İ" ? "i" : c.toLowerCase()] as const);
const upperSuffix = lowerPairs
  .map(([from, to]) => (from === "İ" ? ", 'ı', 'I')" : `, '${to}', '${from}')`))
  .join("");

// SQLite lower() handles ASCII. Look up only the remaining code points, keeping
// the expression depth independent of the alphabet and the input length.
export function lowerExpression(expression: string): string {
  return `(SELECT CASE WHEN term GLOB '*[^ -~]*' THEN (
    WITH RECURSIVE folded(tail, value) AS (
      SELECT term, ''
      UNION ALL
      SELECT substr(tail, 2), value || coalesce(
        CASE WHEN unicode(tail) > 127 THEN
          (SELECT mapped FROM _nileo_lower WHERE code = unicode(tail)) END,
        substr(tail, 1, 1))
      FROM folded WHERE tail <> ''
    ) SELECT value FROM folded WHERE tail = ''
  ) ELSE term END FROM (SELECT lower(${expression}) AS term))`;
}

export function upperExpression(expression: string): string {
  return `${prefix}upper(${expression})${upperSuffix}`;
}
