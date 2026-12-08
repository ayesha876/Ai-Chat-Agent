/**
 * How many customer messages per minute may reach the AI, per sender and for everyone together.
 * In memory: there is one server. Only allowed messages count, so one sender who floods cannot
 * use up the total for the others.
 */
import { rules } from '../config/rules.js';

const WINDOW_MS = 60_000;

/** Which limit was reached; null = allowed. */
export type LimitReached = 'sender' | 'total' | null;

export class RateLimiter {
  /** Allowed messages of the last minute, oldest first. */
  private recent: readonly { sender: string; at: number }[] = [];

  constructor(private readonly max: { perSender: number; total: number }) {}

  check(sender: string, now: number): LimitReached {
    this.recent = this.recent.filter((m) => now - m.at < WINDOW_MS);
    if (this.recent.filter((m) => m.sender === sender).length >= this.max.perSender) return 'sender';
    if (this.recent.length >= this.max.total) return 'total';
    this.recent = [...this.recent, { sender, at: now }];
    return null;
  }

  reset(): void {
    this.recent = [];
  }
}

export const inboundLimiter = new RateLimiter({
  perSender: rules.limits.messages_per_minute_per_customer,
  total: rules.limits.messages_per_minute_total,
});
