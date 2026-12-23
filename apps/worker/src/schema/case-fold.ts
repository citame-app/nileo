// workerd lower() covers ASCII. Keep room under SQLite's depth limit of 100 for enclosing queries.
const upper = "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞĀĂĄĆČĎĐĒĖĘĚĞĢİĶŁŃŇŐŒŘŚŞŠŢŤŮŰŸŹŻŽȘȚẞ";
const prefix = "replace(".repeat(upper.length);
const lowerSuffix = Array.from(
  upper,
  (c) => `, '${c}', '${c === "İ" ? "i" : c.toLowerCase()}')`,
).join("");
const upperSuffix = Array.from(upper, (c) =>
  c === "İ" ? ", 'ı', 'I')" : `, '${c.toLowerCase()}', '${c}')`,
).join("");

/** Use the same SQL for name indexes and their lookups. Pass SQL with bound values. */
export function lowerExpression(expression: string): string {
  return `${prefix}lower(${expression})${lowerSuffix}`;
}

export function upperExpression(expression: string): string {
  return `${prefix}upper(${expression})${upperSuffix}`;
}
