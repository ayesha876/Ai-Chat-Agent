import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { dataDeletionPage, privacyPage, registerLegalPages } from '../../src/legal/pages.js';

function appWith(name: string): express.Express {
  const app = express();
  registerLegalPages(app, name);
  return app;
}

describe('privacy policy page', () => {
  it('names the business and covers every required section', () => {
    const html = privacyPage('[Business Name]');
    expect(html).toContain('[Business Name]');
    for (const words of [
      'name, phone number, city',
      'design or logo files',
      'quotes',
      'deleted after 90 days',
      'never sold',
      'couriers',
      'only to print',
      'automated',
      'team member',
      '/data-deletion',
    ]) {
      expect(html).toContain(words);
    }
  });

  it('lists the printing products', () => {
    expect(privacyPage('X')).toContain('shirts, caps, tote bags, mugs, bottles, stickers, cards, flex, shields and pens');
  });

  it('escapes the business name so it cannot inject HTML', () => {
    const html = privacyPage('<script>alert(1)</script> & Co');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; Co');
  });

  it('is a mobile friendly page with no scripts or outside resources', () => {
    for (const html of [privacyPage('X'), dataDeletionPage('X')]) {
      expect(html).toMatch(/^<!DOCTYPE html>/);
      expect(html).toContain('name="viewport"');
      expect(html).not.toMatch(/<script|<img|<iframe|<link|https?:\/\//i);
    }
  });
});

describe('data deletion page', () => {
  it('explains how to ask for deletion on WhatsApp', () => {
    const html = dataDeletionPage('Acme Prints');
    expect(html).toContain('Acme Prints');
    expect(html).toContain('WhatsApp');
    expect(html).toContain('delete my data');
    expect(html).toContain('/privacy');
  });
});

describe('legal routes', () => {
  it('serves /privacy as HTML with strict security headers', async () => {
    const res = await request(appWith('Acme Prints')).get('/privacy');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html; charset=utf-8/);
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.text).toContain('Acme Prints');
  });

  it('serves /data-deletion as HTML', async () => {
    const res = await request(appWith('Acme Prints')).get('/data-deletion');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('delete my data');
  });

  it('serves the same pages for HEAD requests (link checkers)', async () => {
    const res = await request(appWith('X')).head('/privacy');
    expect(res.status).toBe(200);
  });
});
