/**
 * Removes NUL characters from every string in a parsed payload. Postgres text
 * and jsonb cannot store \u0000, so one such character would otherwise make
 * the webhook fail on every Meta retry.
 */
export function stripNulChars(value: unknown): unknown {
  if (typeof value === 'string') return value.includes('\u0000') ? value.replaceAll('\u0000', '') : value;
  if (Array.isArray(value)) return value.map(stripNulChars);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [stripNulChars(k) as string, stripNulChars(v)]),
    );
  }
  return value;
}
