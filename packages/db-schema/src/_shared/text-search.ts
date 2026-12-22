import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/**
 * "Column contains this text, ignoring case", the same on SQLite and Postgres.
 * Plain LIKE ignores case only on SQLite, and only Postgres treats a backslash
 * as an escape without being told, so a bare `like()` differs on both counts.
 */
export function containsText(column: AnyColumn, text: string): SQL {
  const literal = text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return sql`lower(${column}) LIKE lower(${`%${literal}%`}) ESCAPE '\\'`;
}
