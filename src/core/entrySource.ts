/**
 * Works out where a conversation came from, which decides whether Meta's
 * free entry point window applies. Meta's referral object has no explicit
 * platform field, so FB vs IG is inferred from the ad's source_url host.
 * Verify this against a real IG ad payload before go-live (see Phase 1 limitations).
 */
import type { Referral } from '../webhook/types.js';

export type EntrySource = 'fb' | 'ig' | 'meta_ad' | 'tiktok' | 'organic';

const IG_HOSTS = ['instagram.com', 'instagr.am', 'ig.me'];
const FB_HOSTS = ['fb.me', 'facebook.com', 'fb.com', 'fb.watch', 'm.me'];

function hostMatches(host: string, list: string[]): boolean {
  return list.some((h) => host === h || host.endsWith(`.${h}`));
}

export function detectEntrySource(referral: Referral | undefined): EntrySource {
  if (!referral) return 'organic';
  let host = '';
  try {
    host = referral.source_url ? new URL(referral.source_url).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  if (hostMatches(host, IG_HOSTS)) return 'ig';
  if (hostMatches(host, FB_HOSTS)) return 'fb';
  return 'meta_ad';
}

/** Pre-filled text of a TikTok link, such as "Hi TikTok K-12". */
export const mentionsTikTok = (text: string | null | undefined): boolean => /\btik\s?tok\b|ٹک\s?ٹاک/i.test(text ?? '');

/** Only Click-to-WhatsApp *ads* open a free entry point window (not post referrals). */
export function opensFreeWindow(referral: Referral | undefined): boolean {
  return referral?.source_type === 'ad';
}
