import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  JevBrowser,
  MemoryTrajectoryStore,
  checkStorageStateFreshness,
  evaluateSafetyPolicy,
  renderRunReportHtml,
} from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { engine, fixtureBrowser } from './helpers.mjs';

async function connectMcp(t, core, options = {}) {
  const server = createMcpServer(core, options);
  const client = new Client({ name: 'polku-prod', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);
  return { client };
}

test('strictHeal separates HEALED from PASS, emits Playwright diff patch, and renders in HTML report', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const store = new MemoryTrajectoryStore();
  const repairEngine = engine((question) => {
    if ('commit' in question.criteria) return 'commit';
    const match = Object.entries(question.criteria).find(([, c]) => JSON.stringify(c).includes('Confirm Booking') || JSON.stringify(c).includes('Save Booking'));
    return match ? match[0] : ('__done__' in question.criteria ? '__done__' : Object.keys(question.criteria)[0]);
  });
  const core = new JevBrowser({ page, engine: repairEngine });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  // First run records "Save Booking"
  await page.setContent('<button id="b" onclick="document.getElementById(\'s\').textContent=\'Saved\'">Save Booking</button><div id="s"></div>');
  const first = await core.run('Click Save Booking', {

    expect: { target: '#s', property: 'text', expected: 'Saved' },
    trajectory: { store, repairEngine },
    strictHeal: true,
  });
  assert.equal(first.status, 'complete');

  // UI drifts: button renamed to "Confirm Booking"
  await page.setContent('<button id="b" onclick="document.getElementById(\'s\').textContent=\'Saved\'">Confirm Booking</button><div id="s"></div>');
  const healed = await core.run('Click Save Booking', {
    expect: { target: '#s', property: 'text', expected: 'Saved' },
    trajectory: { store, repairEngine, record: false },
    strictHeal: true,
    postAuditPreset: 'mobile-one-hand',
  });
  assert.equal(healed.status, 'healed');
  assert.equal(healed.reason, 'self-healed');
  assert.equal(healed.replay.verdict, 'healed');
  assert.equal(healed.replay.heals.length, 1);
  assert.match(healed.replay.heals[0].playwrightPatch.before, /Save Booking/);
  assert.match(healed.replay.heals[0].playwrightPatch.after, /Confirm Booking/);
  assert.ok(healed.designAudit, 'postAuditPreset should attach mobile-one-hand designAudit');

  const html = renderRunReportHtml(healed, { title: 'Polku CI Report' });
  assert.match(html, /HEALED Locator Diff Patches/);
  assert.match(html, /Save Booking/);
  assert.match(html, /Confirm Booking/);
  assert.match(html, /Design Audit/);
});

test('mobile-one-hand preset detects sticky-bar occlusion, <44px touch targets, and ignored prefers-reduced-motion', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body { margin: 0; height: 1200px; }
      @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      #sticky-bar { position: fixed; bottom: 0; left: 0; right: 0; height: 80px; background: #111; color: #fff; z-index: 99; }
      #covered-btn { position: fixed; bottom: 20px; left: 20px; width: 120px; height: 48px; z-index: 1; }
      #tiny-btn { width: 28px; height: 28px; }
      #spinner { width: 40px; height: 40px; background: #3b82f6; animation: spin 1s linear infinite; }
    </style>
    <main>
      <button id="tiny-btn">X</button>
      <div id="spinner"></div>
      <button id="covered-btn">Submit</button>
      <div id="sticky-bar">Sticky Bottom Nav</div>
    </main>
  `);
  const { client } = await connectMcp(t, core);
  const res = await client.callTool({ name: 'browser_design_audit', arguments: { preset: 'mobile-one-hand' } });
  assert.notEqual(res.isError, true);
  assert.equal(res.structuredContent.passed, false);
  const kinds = res.structuredContent.runs[0].issues.map(i => i.kind);
  assert.ok(kinds.includes('sticky_occlusion'), `Expected sticky_occlusion in ${JSON.stringify(kinds)}`);
  assert.ok(kinds.includes('small_touch_target'), `Expected small_touch_target in ${JSON.stringify(kinds)}`);
  assert.ok(kinds.includes('reduced_motion_ignored'), `Expected reduced_motion_ignored in ${JSON.stringify(kinds)}`);
  // Viewport must be restored after mobile-one-hand sweep
  assert.deepEqual(page.viewportSize(), { width: 1280, height: 800 });
});

test('perf_audit aggregates Server-Timing, detects HTTP 5xx & console errors, and evaluates budgets', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/fail') {
      res.writeHead(500, { 'content-type': 'application/json', 'server-timing': 'db;dur=42.5, render;dur=12.0' });
      res.end('{"error":"boom"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'server-timing': 'app;dur=18.2;desc="SSR"' });
    res.end(`
      <html><body>
        <h1>Server-Timing Test</h1>
        <script>
          fetch('/api/fail').catch(() => {});
          console.error('Unhandled API 500');
        </script>
      </body></html>
    `);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => server.close());

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  await core.goto(`http://127.0.0.1:${port}/`);
  await page.waitForTimeout(150);

  const audit = await core.perfAudit({
    sampleFpsMs: 120,
    budgets: { maxServerTimingMs: 30, failOn5xx: true, failOnConsoleError: true },
  });
  assert.ok(audit.serverTimingSummary.app, 'Document Server-Timing "app" must be captured');
  assert.ok(audit.serverTimingSummary.db, 'Resource Server-Timing "db" must be captured');
  assert.equal(audit.health.http5xxCount, 1);
  assert.ok(audit.health.consoleErrorCount >= 1);
  assert.equal(audit.passed, false);
  assert.ok(audit.violations.some(v => v.includes('5xx')));
  assert.ok(audit.violations.some(v => v.includes('Server-Timing')));
  assert.ok(audit.violations.some(v => v.includes('console error')));
});

test('storageState TTL freshness check and SafetyPolicy block checkout/destructive POST requests', async t => {
  // 1. TTL check
  const dir = mkdtempSync(join(tmpdir(), 'jev-ttl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const statePath = join(dir, 'auth.json');
  writeFileSync(statePath, JSON.stringify({ cookies: [], origins: [] }));
  assert.equal(checkStorageStateFreshness(statePath, 60_000).fresh, true);
  const oldTime = new Date(Date.now() - 120_000);
  utimesSync(statePath, oldTime, oldTime);
  assert.equal(checkStorageStateFreshness(statePath, 60_000).fresh, false);

  // 2. Unit evaluation of SafetyPolicy
  const policy = {
    allowedOrigins: ['127.0.0.1'],
    blockedUrlPatterns: ['**/checkout**', '**/stripe.com/**'],
    blockedRequests: [{ method: 'POST', urlPattern: '**/account/delete**', reason: 'Destructive account deletion blocked' }],
  };
  assert.ok(evaluateSafetyPolicy(policy, { url: 'http://127.0.0.1:3000/checkout/pay', isNavigation: true }));
  assert.ok(evaluateSafetyPolicy(policy, { url: 'http://127.0.0.1:3000/api/account/delete', method: 'POST' }));
  assert.equal(evaluateSafetyPolicy(policy, { url: 'http://127.0.0.1:3000/lessons', method: 'GET', isNavigation: true }), undefined);

  // 3. Live browser enforcement of SafetyPolicy
  let deleteHitServer = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/account/delete') {
      deleteHitServer = true;
      res.writeHead(200);
      res.end('deleted');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><button id="del" onclick="fetch(\'/api/account/delete\', { method: \'POST\' }).catch(()=>{})">Delete</button></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => server.close());

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page, safetyPolicy: policy });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  // Blocked navigation to /checkout
  await assert.rejects(core.goto(`http://127.0.0.1:${port}/checkout/start`), { code: 'ACTION_DENIED' });

  // Allowed page, then destructive POST is blocked before hitting the server
  await core.goto(`http://127.0.0.1:${port}/dashboard`);
  await core.native({ command: 'click', target: '#del' });
  await page.waitForTimeout(100);
  assert.equal(deleteHitServer, false, 'Destructive POST must never reach the server');
  assert.ok(core.getBlockedPolicyEvents().some(e => e.method === 'POST' && e.reason.includes('Destructive')));
});

test('SafetyPolicy rules treat a literal ? as the query separator and case or percent-encoding cannot evade them', () => {
  const query = {
    blockedUrlPatterns: ['*/users/delete?id=*', '**/account/delete?confirm=true**', '**/stripe.com/**'],
    blockedRequests: [{ method: 'POST', urlPattern: '*/api/users/*/destroy?hard=true*', reason: 'Destructive' }],
  };
  const blocked = (policy, url, method) => assert.ok(evaluateSafetyPolicy(policy, { url, method }), `${method ?? 'GET'} ${url} must be blocked`);
  // `?` is literal. It used to compile into a regex quantifier, so a rule holding one silently matched nothing.
  blocked(query, 'https://app.example.com/users/delete?id=5');
  blocked(query, 'https://app.example.com/account/delete?confirm=true');
  blocked(query, 'https://app.example.com/api/users/42/destroy?hard=true', 'POST');
  // Matching ignores case.
  blocked(query, 'https://APP.example.com/USERS/delete?ID=5');
  blocked(query, 'https://STRIPE.COM/v3/');
  // The rules stay precise: another path, the same rule's URL without its query, or a POST-only URL fetched with GET.
  assert.equal(evaluateSafetyPolicy(query, { url: 'https://app.example.com/users/list?id=5' }), undefined);
  assert.equal(evaluateSafetyPolicy(query, { url: 'https://app.example.com/users/delete' }), undefined);
  assert.equal(evaluateSafetyPolicy(query, { url: 'https://app.example.com/api/users/42/destroy?hard=true', method: 'GET' }), undefined);
  assert.equal(evaluateSafetyPolicy(query, { url: 'https://app.example.com/api/users/42/destroy?hard=true', method: 'POST' }), 'Destructive');

  const encoded = { blockedUrlPatterns: ['**/account/delete**'] };
  // A percent-encoded path (also %3F for ?, double encoding, or a stray malformed escape) decodes to the blocked path.
  blocked(encoded, 'https://app.example.com/account/%64elete?confirm=true');
  blocked(encoded, 'https://app.example.com/account/delete%3Fconfirm=true');
  blocked(encoded, 'https://app.example.com/%61ccount/%2564elete');
  blocked(encoded, 'https://app.example.com/account/%64elete%ZZ');
  assert.equal(evaluateSafetyPolicy(encoded, { url: 'https://app.example.com/account/undelete' }), undefined);
  assert.equal(evaluateSafetyPolicy(encoded, { url: 'https://app.example.com/help/deleting-your-account' }), undefined);
});

test('SafetyPolicy stops a percent-encoded click before it leaves the browser', async t => {
  let deleteHitServer = false;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/%64elete') || req.url.startsWith('/delete')) { deleteHitServer = true; res.writeHead(200); res.end('deleted'); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><a id="l" href="/%64elete?id=7">go</a></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => server.close());

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page, safetyPolicy: { blockedUrlPatterns: ['**/delete**'] } });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  await core.goto(`http://127.0.0.1:${port}/dashboard`);
  await core.native({ command: 'click', target: '#l' }).catch(() => undefined);
  await page.waitForTimeout(200);
  assert.equal(deleteHitServer, false, 'The encoded destructive navigation must never reach the server');
  assert.ok(core.getBlockedPolicyEvents().some(e => e.reason.includes('blockedUrlPatterns')));
});

// Known gap, kept executable so the fix lands with this test already in place: Playwright never pauses a
// redirect hop for context.route(), so the policy cannot see it in any engine. Chromium needs a CDP session
// with Fetch.enable({ handleRedirects: true }); Firefox and WebKit have no equivalent.
test('SafetyPolicy stops a server redirect into a blocked path before it leaves the browser', {
  todo: 'Redirect hops bypass context.route (PR #89 review); the redirected request currently reaches the server.',
}, async t => {
  let checkoutHitServer = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/redir') { res.writeHead(302, { location: '/checkout/start' }); res.end(); return; }
    if (req.url.startsWith('/checkout')) { checkoutHitServer = true; res.writeHead(200); res.end('checkout'); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><a id="l" href="/redir">go</a></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => server.close());

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page, safetyPolicy: { blockedUrlPatterns: ['**/checkout**'] } });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  await core.goto(`http://127.0.0.1:${port}/dashboard`);
  await assert.rejects(core.goto(`http://127.0.0.1:${port}/redir`));
  assert.equal(checkoutHitServer, false, 'The redirected navigation must never reach the server');
  assert.ok(core.getBlockedPolicyEvents().some(e => e.url.includes('/checkout')));
});
