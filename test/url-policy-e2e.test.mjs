import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  ChatCompletionsImageUnderstanding,
  JevBrowser,
  JevDecisionEngine,
  OpenAIDecisionEngine,
  SystemOneScreenJudge,
} from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

const engineName = process.env.JEV_BROWSER ?? 'chromium';
const chromiumOnly = engineName !== 'chromium' && 'HTTP redirect hop interception requires Chromium CDP Fetch.';
const unverifiedRedirects = () => (engineName === 'chromium' ? {} : { allowUnverifiedRedirects: true });

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { server, port: server.address().port };
}

test('Playwright E2E: explicit origin allowlist enforces port/scheme on redirect hops and blocks subresource SSRF', { skip: chromiumOnly }, async t => {
  const secretHits = [];
  const secret = await startServer(t, (req, res) => {
    secretHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
    res.end('secret-internal-data');
  });

  const appHits = [];
  const app = await startServer(t, (req, res) => {
    appHits.push(`${req.method} ${req.url}`);
    if (req.url === '/redir-other-port') {
      res.writeHead(302, { location: `http://127.0.0.1:${secret.port}/leaked` });
      res.end();
      return;
    }
    if (req.url === '/ok-asset.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('same-origin-ok');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body>
      <div id="status">loaded</div>
      <script>
        window.probe = async (url) => {
          try { const r = await fetch(url); return await r.text(); }
          catch (e) { return 'BLOCKED:' + e.message; }
        };
      </script>
    </body></html>`);
  });

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({
    page,
    allowedDomains: [`http://127.0.0.1:${app.port}`],
    ...unverifiedRedirects(),
  });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });

  await core.goto(`http://127.0.0.1:${app.port}/`);

  // Same-origin subresource works.
  const sameOrigin = await page.evaluate(url => window.probe(url), `http://127.0.0.1:${app.port}/ok-asset.txt`);
  assert.equal(sameOrigin, 'same-origin-ok');

  // Subresource SSRF to a non-allowlisted loopback port or localhost is blocked before hitting the server.
  const ssrfOtherPort = await page.evaluate(url => window.probe(url), `http://127.0.0.1:${secret.port}/secret`);
  assert.ok(ssrfOtherPort.startsWith('BLOCKED:'), `expected SSRF to other port to be blocked, got: ${ssrfOtherPort}`);
  const ssrfLocalhost = await page.evaluate(url => window.probe(url), `http://localhost:${secret.port}/secret`);
  assert.ok(ssrfLocalhost.startsWith('BLOCKED:'), `expected SSRF to localhost to be blocked, got: ${ssrfLocalhost}`);
  assert.deepEqual(secretHits, [], 'SSRF subresource requests must never reach the internal server');

  // Redirect hop to a different port is stopped by RedirectGuard.
  await assert.rejects(core.goto(`http://127.0.0.1:${app.port}/redir-other-port`), /ERR_BLOCKED_BY_CLIENT/);
  assert.deepEqual(secretHits, [], 'Redirect hop to disallowed port must never reach the server');
  assert.ok(core.getBlockedPolicyEvents().some(e => e.reason.includes('Redirect hop:')));
});

test('Playwright E2E: public CDN subresources load by default and are blocked when enforceSubresourceOrigins is true', async t => {
  const app = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body><script>
      window.probe = async (url) => {
        try { const r = await fetch(url); return await r.text(); }
        catch (e) { return 'BLOCKED:' + e.message; }
      };
    </script></body></html>`);
  });

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  await context.route('https://cdn.example.invalid/**', route =>
    route.fulfill({ status: 200, contentType: 'text/plain', headers: { 'access-control-allow-origin': '*' }, body: 'cdn-asset-ok' }),
  );
  const page = await context.newPage();
  const relaxed = new JevBrowser({
    page,
    safetyPolicy: { allowedOrigins: [`http://127.0.0.1:${app.port}`] },
    ...unverifiedRedirects(),
  });
  t.after(async () => {
    await relaxed.close();
    await context.close();
    await browser.close();
  });

  await relaxed.goto(`http://127.0.0.1:${app.port}/`);
  const cdnAllowed = await page.evaluate(() => window.probe('https://cdn.example.invalid/style.css'));
  assert.equal(cdnAllowed, 'cdn-asset-ok');
  await relaxed.close();

  const strictPage = await context.newPage();
  const strict = new JevBrowser({
    page: strictPage,
    safetyPolicy: { allowedOrigins: [`http://127.0.0.1:${app.port}`], enforceSubresourceOrigins: true },
    ...unverifiedRedirects(),
  });
  t.after(() => strict.close());

  await strict.goto(`http://127.0.0.1:${app.port}/`);
  const cdnBlocked = await strictPage.evaluate(() => window.probe('https://cdn.example.invalid/style.css'));
  assert.ok(cdnBlocked.startsWith('BLOCKED:'), `expected strict mode to block public CDN asset, got: ${cdnBlocked}`);
});

test('Offline HTTP E2E: all model and judge clients abort HTTP 302 redirects without following Location', async t => {
  const hits = [];
  const server = await startServer(t, (req, res) => {
    hits.push(req.url);
    if (req.url === '/redirected') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ leaked: true }));
      return;
    }
    res.writeHead(302, { location: '/redirected' });
    res.end();
  });
  const baseURL = `http://127.0.0.1:${server.port}`;
  const req = { state: { s: 1 }, questions: { q: { type: 'choice', instructions: 'pick', criteria: { a: 'A' } } } };

  await assert.rejects(new JevDecisionEngine({ baseURL }).decide(req), { code: 'PROVIDER_ERROR' });
  await assert.rejects(new OpenAIDecisionEngine({ baseURL: `${baseURL}/v1`, model: 'm' }).decide(req), { code: 'PROVIDER_ERROR' });
  await assert.rejects(
    new SystemOneScreenJudge({ baseURL, model: 'm' }).judge({
      images: [{ data: 'AA==', mimeType: 'image/png' }],
      state: {},
      items: { ok: 'Ok?' },
    }),
    { code: 'PROVIDER_ERROR' },
  );
  await assert.rejects(
    new ChatCompletionsImageUnderstanding({ baseURL: `${baseURL}/v1`, model: 'm' }).describe({
      observationId: 'obs-1',
      viewport: { width: 1, height: 1 },
      frames: [{ data: 'AA==', mimeType: 'image/png', capturedAt: '2026-01-01T00:00:00.000Z' }],
    }),
    { code: 'PROVIDER_ERROR' },
  );

  assert.equal(hits.includes('/redirected'), false, `redirect target must never be requested, got hits: ${JSON.stringify(hits)}`);
  assert.equal(hits.length, 4);
});
