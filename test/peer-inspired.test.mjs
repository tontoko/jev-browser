import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JevBrowser, SqliteTrajectoryStore } from '../dist/index.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('atomic act() caches semantic locator in SQLite and replays with zero LLM calls on subsequent runs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-act-'));
  const store = new SqliteTrajectoryStore(join(dir, 'act.sqlite'));
  t.after(() => store.close());
  // Windows cannot delete an open WAL file: this hook runs after the store is closed.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));

  let llmCalls = 0;
  const decider = {
    async decide(req, opts) {
      llmCalls++;
      return engine((_q, _r, id) => {
        if (id === 'action') return c => c?.kind === 'click' && c.target?.name === 'Continue';
        return '__none__';
      }).decide(req, opts);
    },
  };

  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.setContent('<button onclick="document.body.dataset.clicked = String(Number(document.body.dataset.clicked||0)+1)">Continue</button>');
  const r1 = await core.act('Click Continue', { trajectory: store });
  assert.equal(r1.status, 'executed');
  assert.equal(llmCalls, 1);

  // Second atomic act() replays from SQLite with ZERO LLM calls
  const r2 = await core.act('Click Continue', { trajectory: store });
  assert.equal(r2.status, 'executed');
  assert.equal(r2.plan.decision.model, 'trajectory-replay');
  assert.equal(llmCalls, 1);
  assert.equal(await page.evaluate(() => document.body.dataset.clicked), '2');
});

test('expectNetwork completes run immediately on matching HTTP response and attaches matchedNetwork + consoleErrors on failure', async t => {
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/lessons') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'les_123' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <button id="save">Save lesson</button>
        <button id="boom">Broken action</button>
        <script>
          document.getElementById('save').onclick = () => fetch('/api/lessons', { method: 'POST', body: '{}' });
          document.getElementById('boom').onclick = () => console.error('Validation failed: missing teacher');
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const page = await browser.newPage();
  const decider = engine((_q, r, id) => {
    if (id.startsWith('effect_')) return 'commit';
    if (id === 'action') return c => c?.kind === 'click' && c.target?.name === 'Save lesson';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(url);
  const ok = await core.run('Save the lesson.', {
    expectNetwork: { method: 'POST', url: '/api/lessons', status: 201 },
    settleTimeoutMs: 500,
    timeoutMs: 6000,
  });
  assert.equal(ok.status, 'complete');
  assert.equal(ok.matchedNetwork?.length, 1);
  assert.equal(ok.matchedNetwork?.[0]?.status, 201);
  assert.equal(ok.matchedNetwork?.[0]?.method, 'POST');

  // Verify consoleErrors diagnostic capture on a stopped run
  const brokenDecider = engine((_q, _r, id) => {
    if (id.startsWith('effect_')) return 'advance';
    if (id === 'action') return c => c?.kind === 'click' && c.target?.name === 'Broken action';
    return '__none__';
  });
  const core2 = new JevBrowser({ page, engine: brokenDecider });
  t.after(async () => { await core2.close(); });

  const stopped = await core2.run('Trigger broken action.', {
    maxSteps: 10,
    maxNoProgressSteps: 2,
    settleTimeoutMs: 100,
    timeoutMs: 6000,
  });
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.reason, 'no-progress');
  assert.ok(stopped.consoleErrors?.some(msg => msg.includes('Validation failed: missing teacher')));
});
