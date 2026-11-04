/** Human-like reply pause, so answers don't arrive faster than a person could type. */

export interface DelayRule {
  min_seconds: number;
  seconds_per_char: number;
  max_seconds: number;
}

/**
 * Remaining wait (ms) before sending `reply`, given how long generating it already took.
 * Returns 0 in test mode.
 */
export function humanDelayMs(reply: string, elapsedMs: number, rule: DelayRule, testMode: boolean): number {
  if (testMode) return 0;
  const targetSeconds = Math.min(rule.max_seconds, rule.min_seconds + rule.seconds_per_char * reply.length);
  return Math.max(0, Math.round(targetSeconds * 1000 - elapsedMs));
}
