/**
 * HTML of the admin page and its browser script. The page holds no secret: data is fetched
 * from /admin/whatsapp/data after login and put on the page with textContent only.
 * The script is a separate file so the CSP needs no inline script.
 */
import { escapeHtml } from '../legal/pages.js';

export interface PageConfig {
  appId: string;
  esConfigId: string;
  graphVersion: string;
  /** '' = normal Embedded Signup; 'whatsapp_business_app_onboarding' = coexistence. */
  featureType: string;
}

const STYLE = `
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.5;color:#1f2328;background:#f4f5f2}
header{background:#0f3d2e;color:#fff;padding:1rem 1.25rem;display:flex;align-items:center;justify-content:space-between;gap:1rem}
header h1{font-size:1.15rem;margin:0}
main{max-width:60rem;margin:0 auto;padding:1.25rem}
section{background:#fff;border:1px solid #dcded8;border-radius:10px;padding:1.1rem 1.25rem;margin-bottom:1.1rem}
h2{font-size:1.05rem;margin:0 0 .6rem}
p{margin:.3rem 0}
.muted{color:#57606a;font-size:.92rem}
button{font:inherit;cursor:pointer;border-radius:8px;border:1px solid #0f3d2e;background:#0f3d2e;color:#fff;padding:.55rem 1rem}
button:hover{background:#155a43}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:3px solid #f2b705;outline-offset:2px}
button:disabled{opacity:.55;cursor:not-allowed}
button.light{background:#fff;color:#0f3d2e}
.fb{background:#1877f2;border-color:#1877f2}
.fb:hover{background:#166fe0}
.table-wrap{overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:.93rem}
th,td{text-align:left;padding:.45rem .6rem;border-bottom:1px solid #eceee9;white-space:nowrap}
th{color:#57606a;font-weight:600}
.badge{display:inline-block;padding:.05rem .5rem;border-radius:99px;font-size:.8rem;font-weight:600;background:#eceee9}
.badge.ok{background:#d8f3dc;color:#1b5e20}.badge.warn{background:#fff3c4;color:#7a5b00}.badge.bad{background:#fde2e1;color:#9b1c1c}
label{display:block;font-weight:600;margin:.7rem 0 .25rem}
input,select,textarea{font:inherit;width:100%;padding:.5rem .6rem;border:1px solid #c9ccc4;border-radius:8px;background:#fff}
textarea{min-height:6rem;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:.75rem}
.status{margin-top:.6rem;font-weight:600}
.status.ok{color:#1b5e20}.status.error{color:#9b1c1c}
.login{max-width:24rem;margin:12vh auto}
@media (max-width:560px){.row{grid-template-columns:1fr}header{flex-wrap:wrap}}`;

function layout(title: string, body: string, withScript: boolean): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
${body}
${withScript ? '<script src="/admin/whatsapp.js" defer></script>' : ''}
</body>
</html>
`;
}

export function loginPage(error = ''): string {
  const message = error ? `<p class="status error" role="alert">${escapeHtml(error)}</p>` : '';
  return layout(
    'Admin login',
    `<main class="login"><section>
<h1>WhatsApp admin</h1>
<p class="muted">Sign in to manage the WhatsApp Business connection.</p>
<form method="post" action="/admin/login">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required maxlength="200" autofocus>
<p><button type="submit">Sign in</button></p>
</form>
${message}
</section></main>`,
    false,
  );
}

export function adminPage(cfg: PageConfig): string {
  const canConnect = cfg.appId !== '' && cfg.esConfigId !== '';
  const mode = cfg.featureType ? 'Coexistence (number stays on the WhatsApp Business app)' : 'Standard Embedded Signup';
  return layout(
    'WhatsApp Business admin',
    `<header><h1>WhatsApp Business admin</h1>
<form method="post" action="/admin/logout"><button class="light" type="submit">Sign out</button></form></header>
<main id="app" data-app-id="${escapeHtml(cfg.appId)}" data-config-id="${escapeHtml(cfg.esConfigId)}" data-version="${escapeHtml(cfg.graphVersion)}" data-feature-type="${escapeHtml(cfg.featureType)}">
<section aria-labelledby="connect-h">
<h2 id="connect-h">1. Connect WhatsApp Business</h2>
<p class="muted">Opens Meta's Embedded Signup. Mode: ${escapeHtml(mode)}.</p>
<p><button id="connect" class="fb" type="button" disabled>Connect WhatsApp Business</button></p>
<p id="connect-status" class="status" role="status">${canConnect ? 'Loading Facebook SDK…' : 'Set META_APP_ID and META_ES_CONFIG_ID on the server to enable this button.'}</p>
<p class="muted">Account shown below: <span id="source">…</span>, WABA ID <span id="waba">…</span></p>
<p id="note" class="muted"></p>
</section>
<section aria-labelledby="phones-h">
<h2 id="phones-h">2. Phone numbers</h2>
<div class="table-wrap"><table><thead><tr><th>Number</th><th>Display name</th><th>Quality rating</th><th>Status</th></tr></thead>
<tbody id="phones"><tr><td colspan="4">Loading…</td></tr></tbody></table></div>
</section>
<section aria-labelledby="templates-h">
<h2 id="templates-h">3. Message templates</h2>
<div class="table-wrap"><table><thead><tr><th>Name</th><th>Category</th><th>Language</th><th>Status</th></tr></thead>
<tbody id="templates"><tr><td colspan="4">Loading…</td></tr></tbody></table></div>
<p><button id="refresh" class="light" type="button">Refresh</button></p>
</section>
<section aria-labelledby="create-h">
<h2 id="create-h">4. Create template</h2>
<form id="create-form" novalidate>
<label for="t-name">Name</label>
<input id="t-name" name="name" required maxlength="512" pattern="[a-z0-9_]+" placeholder="order_update" autocomplete="off">
<p class="muted">Lowercase letters, digits and underscore only.</p>
<div class="row">
<div><label for="t-category">Category</label><select id="t-category" name="category"><option value="UTILITY">UTILITY</option></select></div>
<div><label for="t-language">Language</label><select id="t-language" name="language"><option value="en">en (English)</option></select></div>
</div>
<label for="t-body">Body text</label>
<textarea id="t-body" name="body" required maxlength="1024" placeholder="Hello {{1}}, your order is ready for pickup. Thank you!"></textarea>
<label for="t-examples">Example values (one per line, only if the body has {{1}}, {{2}} …)</label>
<textarea id="t-examples" name="examples" placeholder="Sara"></textarea>
<p><button id="create" type="submit">Create template</button></p>
<p id="create-status" class="status" role="status"></p>
</form>
</section>
<section aria-labelledby="send-h">
<h2 id="send-h">5. Send test message</h2>
<p class="muted">Sends a text message from the phone number of the account shown above.</p>
<form id="send-form" novalidate>
<label for="s-to">Recipient number</label>
<input id="s-to" name="to" required inputmode="numeric" maxlength="15" pattern="[1-9][0-9]{7,14}" placeholder="923001234567" autocomplete="off">
<p class="muted">Digits only, with the country code. No + and no leading 0.</p>
<label for="s-text">Message</label>
<textarea id="s-text" name="text" required maxlength="1000" placeholder="Hello! This is a test message."></textarea>
<p class="muted"><span id="s-count">0</span> / 1000 characters</p>
<p><button id="send" type="submit">Send</button></p>
<p id="send-status" class="status" role="status"></p>
<p class="muted">"Sent" means Meta accepted the message. Free text reaches only numbers that wrote to us in the last 24 hours (and, on the test number, numbers in its allowed list).</p>
</form>
</section>
</main>`,
    true,
  );
}

/** Browser script. Plain ES2020, no libraries besides the Facebook SDK it loads. */
export const ADMIN_SCRIPT = `'use strict';
(function () {
  var root = document.getElementById('app');
  if (!root) return;
  var cfg = root.dataset;
  function $(id) { return document.getElementById(id); }
  function setStatus(el, text, kind) { el.textContent = text; el.className = 'status' + (kind ? ' ' + kind : ''); }

  async function api(path, options) {
    var res = await fetch(path, Object.assign({ credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } }, options || {}));
    var data = await res.json().catch(function () { return {}; });
    if (res.status === 401) { window.location.reload(); throw new Error('Your session ended. Please sign in again.'); }
    if (!res.ok) throw new Error(data.error || ('Request failed (HTTP ' + res.status + ')'));
    return data;
  }

  function badgeClass(value) {
    var v = String(value).toUpperCase();
    if (['APPROVED', 'CONNECTED', 'GREEN', 'ACTIVE'].indexOf(v) >= 0) return 'badge ok';
    if (['PENDING', 'YELLOW', 'IN_APPEAL', 'PAUSED', 'UNKNOWN'].indexOf(v) >= 0) return 'badge warn';
    if (['REJECTED', 'RED', 'DISABLED', 'BANNED', 'FLAGGED'].indexOf(v) >= 0) return 'badge bad';
    return 'badge';
  }

  function fill(tbodyId, result, columns, badges, emptyText) {
    var tbody = $(tbodyId);
    tbody.replaceChildren();
    function message(text) {
      var tr = document.createElement('tr'); var td = document.createElement('td');
      td.colSpan = columns.length; td.textContent = text; tr.appendChild(td); tbody.appendChild(tr);
    }
    if (result.error) { message('Error: ' + result.error); return; }
    if (!result.rows.length) { message(emptyText); return; }
    result.rows.forEach(function (row) { addRow(tbody, row, columns, badges, false); });
  }

  function addRow(tbody, row, columns, badges, first) {
    var tr = document.createElement('tr');
    columns.forEach(function (key) {
      var td = document.createElement('td');
      if (badges.indexOf(key) >= 0) {
        var span = document.createElement('span'); span.className = badgeClass(row[key]); span.textContent = row[key]; td.appendChild(span);
      } else { td.textContent = row[key]; }
      tr.appendChild(td);
    });
    if (first && tbody.firstChild) tbody.insertBefore(tr, tbody.firstChild); else tbody.appendChild(tr);
  }

  async function loadData() {
    try {
      var d = await api('/admin/whatsapp/data');
      $('source').textContent = d.source;
      $('waba').textContent = d.wabaId;
      $('note').textContent = d.note || '';
      fill('phones', d.phoneNumbers, ['number', 'displayName', 'qualityRating', 'status'], ['qualityRating', 'status'], 'No phone numbers on this account.');
      fill('templates', d.templates, ['name', 'category', 'language', 'status'], ['status'], 'No templates yet.');
    } catch (e) {
      fill('phones', { error: e.message }, ['a', 'b', 'c', 'd'], [], '');
      fill('templates', { error: e.message }, ['a', 'b', 'c', 'd'], [], '');
    }
  }

  // Embedded Signup: the popup reports the WABA ID and phone number ID with postMessage,
  // and FB.login returns a short-lived code that the server swaps for a token.
  var sessionInfo = null;
  var waiters = [];
  var connectStatus = $('connect-status');
  window.addEventListener('message', function (event) {
    if (!/^https:\\/\\/([a-z0-9-]+\\.)*facebook\\.com$/.test(event.origin)) return;
    var data;
    try { data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; } catch (e) { return; }
    if (!data || data.type !== 'WA_EMBEDDED_SIGNUP') return;
    var info = data.data || {};
    if (String(data.event).indexOf('FINISH') === 0 && info.waba_id) {
      sessionInfo = { wabaId: String(info.waba_id), phoneNumberId: info.phone_number_id ? String(info.phone_number_id) : null };
      waiters.splice(0).forEach(function (w) { w(sessionInfo); });
    } else if (data.event === 'CANCEL') {
      setStatus(connectStatus, 'Signup was closed before it finished' + (info.current_step ? ' (step: ' + info.current_step + ')' : '') + '.', 'error');
    } else if (data.event === 'ERROR') {
      setStatus(connectStatus, 'Meta reported an error: ' + (info.error_message || 'unknown error'), 'error');
    }
  });

  function waitForSession(ms) {
    return new Promise(function (resolve) {
      if (sessionInfo) { resolve(sessionInfo); return; }
      var timer = setTimeout(function () { resolve(null); }, ms);
      waiters.push(function (info) { clearTimeout(timer); resolve(info); });
    });
  }

  async function finishConnect(code) {
    setStatus(connectStatus, 'Connecting…');
    var info = await waitForSession(15000);
    if (!info) { setStatus(connectStatus, 'Meta did not send the account details. Please try again.', 'error'); return; }
    try {
      await api('/admin/whatsapp/connect', { method: 'POST', body: JSON.stringify({ code: code, wabaId: info.wabaId, phoneNumberId: info.phoneNumberId }) });
      setStatus(connectStatus, 'Connected ✅', 'ok');
      loadData();
    } catch (e) { setStatus(connectStatus, e.message, 'error'); }
  }

  function startSignup() {
    sessionInfo = null;
    var extras = { setup: {}, sessionInfoVersion: '3' };
    if (cfg.featureType) extras.featureType = cfg.featureType;
    setStatus(connectStatus, 'Waiting for Meta…');
    window.FB.login(function (response) {
      if (!response || !response.authResponse || !response.authResponse.code) {
        setStatus(connectStatus, 'Signup was not completed.', 'error');
        return;
      }
      finishConnect(response.authResponse.code);
    }, { config_id: cfg.configId, response_type: 'code', override_default_response_type: true, extras: extras });
  }

  function loadSdk() {
    if (!cfg.appId || !cfg.configId) return;
    window.fbAsyncInit = function () {
      window.FB.init({ appId: cfg.appId, autoLogAppEvents: true, xfbml: false, version: cfg.version });
      $('connect').disabled = false;
      setStatus(connectStatus, '');
    };
    var s = document.createElement('script');
    s.src = 'https://connect.facebook.net/en_US/sdk.js';
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.onerror = function () { setStatus(connectStatus, 'Could not load the Facebook SDK.', 'error'); };
    document.head.appendChild(s);
  }

  $('connect').addEventListener('click', startSignup);
  $('refresh').addEventListener('click', loadData);

  $('create-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var status = $('create-status');
    var button = $('create');
    var examples = $('t-examples').value.split('\\n').map(function (v) { return v.trim(); }).filter(Boolean);
    var payload = { name: $('t-name').value.trim(), category: $('t-category').value, language: $('t-language').value, body: $('t-body').value.trim(), examples: examples };
    button.disabled = true;
    setStatus(status, 'Sending to Meta…');
    try {
      var t = await api('/admin/whatsapp/templates', { method: 'POST', body: JSON.stringify(payload) });
      setStatus(status, 'Template "' + t.name + '" created. Status: ' + t.status, 'ok');
      var tbody = $('templates');
      if (tbody.rows.length === 1 && tbody.rows[0].cells.length === 1) tbody.replaceChildren();
      addRow(tbody, t, ['name', 'category', 'language', 'status'], ['status'], true);
      $('create-form').reset();
    } catch (e) { setStatus(status, e.message, 'error'); }
    finally { button.disabled = false; }
  });

  var sendText = $('s-text');
  sendText.addEventListener('input', function () { $('s-count').textContent = String(sendText.value.length); });

  $('send-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var status = $('send-status');
    var button = $('send');
    var payload = { to: $('s-to').value.trim(), text: sendText.value.trim() };
    if (!/^[1-9][0-9]{7,14}$/.test(payload.to)) { setStatus(status, 'Number: digits only with the country code (e.g. 923001234567).', 'error'); return; }
    if (!payload.text) { setStatus(status, 'Enter the message text.', 'error'); return; }
    button.disabled = true;
    setStatus(status, 'Sending…');
    try {
      var r = await api('/admin/whatsapp/send', { method: 'POST', body: JSON.stringify(payload) });
      setStatus(status, 'Sent ✅ Message ID: ' + r.messageId, 'ok');
      sendText.value = '';
      $('s-count').textContent = '0';
    } catch (e) { setStatus(status, e.message, 'error'); }
    finally { button.disabled = false; }
  });

  loadSdk();
  loadData();
})();
`;
