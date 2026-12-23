// workerd lower() covers ASCII. Keep room under SQLite's depth limit of 100 for enclosing queries.
const upper = "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞĀĂĄĆČĎĐĒĖĘĚĞĢİĶŁŃŇŐŒŘŚŞŠŢŤŮŰŸŹŻŽȘȚẞ";
const prefix = "replace(".repeat(upper.length);
const suffix = Array.from(upper, (c) => `, '${c}', '${c === "İ" ? "i" : c.toLowerCase()}')`).join(
  "",
);

/** Use the same SQL for name indexes and their lookups. Pass SQL with bound values. */
export function lowerExpression(expression: string): string {
  return `${prefix}lower(${expression})${suffix}`;
}
