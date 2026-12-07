/**
 * businesses/<id>/knowledge.md uses [TO FILL] and [CONFIRM] for info the owner has not given or
 * not confirmed yet. Before the knowledge goes into the prompt, every such value is replaced
 * by UNKNOWN, so the AI never sees it and cannot tell it to a customer (the prompt already
 * says: info not in KNOWLEDGE -> hand off).
 *
 *   "- Working hours: [TO FILL]"                     -> "- Working hours: UNKNOWN ..."
 *   "- SET: 3100 [CONFIRM: ...]"                     -> "- SET: UNKNOWN ..."   (value hidden)
 *   "- Delivery time: Lahore ... [TO FILL: other cities]"
 *                                                    -> known part kept, "(other cities: UNKNOWN ...)"
 *   "### K-15 Name [CONFIRM: ...]" / "### P-35 [NAME TO FILL] ..."
 *                                                    -> "### K-15 (name not confirmed: ...)", prices below stay
 *   "- All prices are in PKR. [CONFIRM]" and the inches line are kept as facts (owner's decision).
 */

export const UNKNOWN = 'UNKNOWN (not confirmed yet: never tell the customer; if asked, hand off)';
const HIDDEN_NAME = '(name not confirmed: call it only by its code)';

/** Matches [TO FILL], [TO FILL: note], [NAME TO FILL], [CONFIRM], [CONFIRM: note]. */
const MARKER_RE = /\[(?:[A-Z ]*TO FILL|CONFIRM)(?::([^\]]*))?\]/;
const MARKER_RE_ALL = new RegExp(MARKER_RE.source, 'g');

/** Lines the owner confirmed as facts: the marker is removed and the line is kept. */
const KEEP_AS_FACT = [/^\s*-\s*All prices are in PKR\b/i, /^\s*-\s*All sizes are in inches\b/i];

const HEADING_CODE_RE = /^(#+)\s+([A-Z]-\d+)\b/;
const PREFIX_RE = /^(\s*(?:-\s+)?)/;

const endsWithLabel = (s: string) => /[:?]$/.test(s);

function markLine(line: string): string {
  const marker = MARKER_RE.exec(line);
  if (!marker) return line;

  if (KEEP_AS_FACT.some((re) => re.test(line))) return line.replace(MARKER_RE_ALL, '').trimEnd();

  const heading = HEADING_CODE_RE.exec(line);
  if (heading) return `${heading[1]} ${heading[2]} ${HIDDEN_NAME}`;

  const prefix = PREFIX_RE.exec(line)?.[1] ?? '';
  const before = line.slice(prefix.length, marker.index).trimEnd();
  const isConfirm = marker[0].startsWith('[CONFIRM');

  if (!before) return `${prefix}${UNKNOWN}`;
  if (endsWithLabel(before)) return `${prefix}${before} ${UNKNOWN}`;

  if (isConfirm) {
    // The value itself is doubtful: hide it, keep only a "label:" when there is one.
    const colon = before.indexOf(':');
    return colon >= 0 ? `${prefix}${before.slice(0, colon + 1)} ${UNKNOWN}` : `${prefix}${UNKNOWN}`;
  }

  // Known info followed by a [TO FILL: note]: keep the known part, the note's topic is unknown.
  const note = marker[1]?.trim() || 'more details';
  return `${prefix}${before} (${note}: ${UNKNOWN})`;
}

export function markUnknownInfo(knowledge: string): string {
  return knowledge.split('\n').map(markLine).join('\n');
}
