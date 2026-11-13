/**
 * Meta's 24h customer service window (Phase 7). Plain (non-template) messages, i.e. everything
 * the bot sends, are only accepted while it is open: 24h after the customer's last message.
 * After that Meta rejects the send with error 131047 ("re-engagement message").
 */

/** Meta error code: more than 24 hours since the customer last wrote. */
export const WINDOW_CLOSED_CODE = 131047;

const MINUTE_MS = 60_000;

/**
 * True if a plain message sent now still lands inside the window. `safetyMinutes` closes it a
 * little early, so a reply that takes a moment to go out never arrives after expiry.
 */
export function isServiceWindowOpen(expiresAt: Date | null, now: Date, safetyMinutes: number): boolean {
  if (!expiresAt) return false;
  return expiresAt.getTime() - safetyMinutes * MINUTE_MS > now.getTime();
}

/** Numeric Meta error codes from a status webhook's `errors` array (malformed entries skipped). */
export function statusErrorCodes(errors: readonly unknown[] | undefined): number[] {
  const codes: number[] = [];
  for (const e of errors ?? []) {
    const raw = (e as { code?: unknown } | null)?.code;
    const code = typeof raw === 'string' ? Number(raw) : raw;
    if (typeof code === 'number' && Number.isInteger(code)) codes.push(code);
  }
  return codes;
}
