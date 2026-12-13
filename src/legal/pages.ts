/**
 * Public legal pages Meta asks for before an app goes Live: /privacy and /data-deletion.
 * Plain static HTML: no scripts, no cookies, no tracking, no outside resources.
 * The business name comes from config (PRIVACY_BUSINESS_NAME) and is HTML-escaped.
 */
import type { Express, Response } from 'express';

const PRODUCTS = 'shirts, caps, tote bags, mugs, bottles, stickers, cards, flex, shields and pens';
const RAW_TEXT_DAYS = 90;

// Inline CSS only; everything else is blocked. The page cannot be framed or send a referrer.
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'public, max-age=3600',
};

const STYLE = `
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.6;color:#1f2328;background:#fafaf7}
main{max-width:42rem;margin:0 auto;padding:1.5rem 1.25rem 3rem}
h1{font-size:1.6rem;line-height:1.25;margin:0 0 .25rem}
h2{font-size:1.1rem;margin:1.75rem 0 .35rem}
p,li{font-size:1rem}
ul{padding-left:1.25rem}
.lead{color:#57606a;margin-top:0}
a{color:#0b5cad}
footer{margin-top:2.5rem;font-size:.9rem;color:#57606a}`;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

export function privacyPage(businessName: string): string {
  const name = escapeHtml(businessName);
  return layout(
    `Privacy Policy - ${name}`,
    `<h1>Privacy Policy</h1>
<p class="lead">${name}: WhatsApp assistant for custom printing on ${PRODUCTS}.</p>

<h2>What we collect</h2>
<ul>
<li>Your name, phone number, city and delivery address.</li>
<li>Order details: product, print type, size and quantity.</li>
<li>The messages you send us on WhatsApp.</li>
<li>Any design or logo files you send us.</li>
</ul>

<h2>Why we use it</h2>
<p>To answer your questions, give you quotes, and process and deliver your orders.</p>

<h2>How we store it</h2>
<p>Your information is kept in a secure database. The text of your messages is deleted after ${RAW_TEXT_DAYS} days. Order records are kept as long as we need them to run the business (for example for deliveries, returns and accounts).</p>

<h2>Who we share it with</h2>
<p>Your information is never sold. We share it only with couriers, and only what they need to deliver your order.</p>

<h2>Your design files</h2>
<p>Design and logo files you send are used only to print your order.</p>

<h2>Automated assistant</h2>
<p>Replies on our WhatsApp may be automated. A team member can take over the chat at any time.</p>

<h2>Deleting your data</h2>
<p>You can ask us to delete your data at any time by messaging us on WhatsApp. See <a href="/data-deletion">how to ask for data deletion</a>.</p>

<footer>${name}</footer>`,
  );
}

export function dataDeletionPage(businessName: string): string {
  const name = escapeHtml(businessName);
  return layout(
    `Data Deletion - ${name}`,
    `<h1>Delete your data</h1>
<p class="lead">How to ask ${name} to delete the information we hold about you.</p>

<h2>How to ask</h2>
<ol>
<li>Message us on WhatsApp from the number you used to chat with us.</li>
<li>Write: <strong>delete my data</strong>.</li>
<li>We confirm on WhatsApp once your data has been deleted.</li>
</ol>

<h2>What we delete</h2>
<p>Your name, phone number, city, address, messages and any design or logo files you sent us.</p>

<h2>What we may keep</h2>
<p>If you placed an order, we may keep the order record where the law or our accounts require it. It is never sold and never used for anything else.</p>

<p>Read our <a href="/privacy">Privacy Policy</a>.</p>

<footer>${name}</footer>`,
  );
}

function sendPage(res: Response, html: string): void {
  res.set(SECURITY_HEADERS).type('html').send(html);
}

/** Adds GET /privacy and GET /data-deletion. Pages are built once: the name only changes on restart. */
export function registerLegalPages(app: Express, businessName: string): void {
  const privacy = privacyPage(businessName);
  const deletion = dataDeletionPage(businessName);
  app.get('/privacy', (_req, res) => sendPage(res, privacy));
  app.get('/data-deletion', (_req, res) => sendPage(res, deletion));
}
