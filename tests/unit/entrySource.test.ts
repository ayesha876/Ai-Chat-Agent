import { describe, expect, it } from 'vitest';
import { detectEntrySource, opensFreeWindow } from '../../src/core/entrySource.js';
import { fbAdReferral, igAdReferral } from '../../simulator/payloads.js';

describe('entry source detection', () => {
  it('no referral means organic (TikTok also arrives without a referral)', () => {
    expect(detectEntrySource(undefined)).toBe('organic');
  });

  it('fb.me / facebook.com ad URLs are Facebook', () => {
    expect(detectEntrySource(fbAdReferral())).toBe('fb');
    expect(detectEntrySource({ source_url: 'https://www.facebook.com/123/posts/456', source_type: 'post' })).toBe('fb');
  });

  it('instagram.com ad URLs are Instagram', () => {
    expect(detectEntrySource(igAdReferral())).toBe('ig');
  });

  it('unknown or invalid URLs fall back to a generic Meta ad', () => {
    expect(detectEntrySource({ source_url: 'https://example.com/x', source_type: 'ad' })).toBe('meta_ad');
    expect(detectEntrySource({ source_url: 'not a url', source_type: 'ad' })).toBe('meta_ad');
    expect(detectEntrySource({ source_type: 'ad' })).toBe('meta_ad');
  });

  it('does not match look-alike hosts', () => {
    expect(detectEntrySource({ source_url: 'https://notfacebook.com/x', source_type: 'ad' })).toBe('meta_ad');
  });

  it('only ads open the free entry point window, not post referrals', () => {
    expect(opensFreeWindow(fbAdReferral())).toBe(true);
    expect(opensFreeWindow({ source_url: 'https://fb.me/x', source_type: 'post' })).toBe(false);
    expect(opensFreeWindow(undefined)).toBe(false);
  });
});
