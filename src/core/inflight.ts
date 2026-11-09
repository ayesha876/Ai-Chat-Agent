/**
 * Race guard for echoes: AI messages currently being sent (per customer).
 * Between the Graph API accepting our message and us storing its wamid there is a short
 * window. If Meta echoes our own message in that window, the echo handler would not find
 * the wamid yet and could mistake it for an owner takeover. While a send is in flight,
 * an echo with the same text for the same customer is recognised as ours.
 * In-memory: correct for the single-instance deployment this project targets.
 */
const inFlight = new Map<string, Map<string, number>>(); // waId -> normalized text -> count

/** WhatsApp may trim or re-wrap whitespace in an echo; compare on collapsed whitespace. */
const norm = (text: string) => text.trim().replace(/\s+/g, ' ');

export function beginSend(waId: string, rawText: string): () => void {
  const text = norm(rawText);
  const texts = inFlight.get(waId) ?? new Map<string, number>();
  texts.set(text, (texts.get(text) ?? 0) + 1);
  inFlight.set(waId, texts);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (texts.get(text) ?? 1) - 1;
    if (n > 0) texts.set(text, n);
    else texts.delete(text);
    if (texts.size === 0) inFlight.delete(waId);
  };
}

export function isInFlight(waId: string, text: string | undefined): boolean {
  return text !== undefined && (inFlight.get(waId)?.has(norm(text)) ?? false);
}
