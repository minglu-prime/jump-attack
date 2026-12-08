/**
 * Parses a JSON object column safely. Logs a warning with the table/row id and returns `{}` on malformed JSON or
 * non-object values (e.g. `"null"`, arrays, primitives) so one bad cell never crashes a screen.
 */
export function safeJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  raw: string | null | undefined,
  table: string,
  rowId: string | number,
  column = 'detail',
): Partial<T> {
  if (raw == null || raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<T>;
    }
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
    console.warn(`[db] Expected JSON object in ${table}.${column} (id=${String(rowId)}), got ${kind}`);
    return {};
  } catch (err) {
    console.warn(`[db] Malformed JSON in ${table}.${column} (id=${String(rowId)}):`, err);
    return {};
  }
}

/**
 * Parses a JSON array column safely. Logs a warning with the table/row id and returns `[]` on malformed JSON or
 * non-array values.
 */
export function safeJsonArray<T = unknown>(
  raw: string | null | undefined,
  table: string,
  rowId: string | number,
  column: string,
): T[] {
  if (raw == null || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as T[];
    const kind = parsed === null ? 'null' : typeof parsed;
    console.warn(`[db] Expected JSON array in ${table}.${column} (id=${String(rowId)}), got ${kind}`);
    return [];
  } catch (err) {
    console.warn(`[db] Malformed JSON in ${table}.${column} (id=${String(rowId)}):`, err);
    return [];
  }
}
