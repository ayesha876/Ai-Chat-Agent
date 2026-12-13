/** Customer text in owner messages: one line, so it can never look like another line of the alert. */
const MAX_FIELD_CHARS = 120;

export function oneLine(parts: readonly (string | number | null | undefined)[], max = MAX_FIELD_CHARS): string {
  const text = parts
    .filter((p) => p !== null && p !== undefined && p !== '')
    .join(', ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
