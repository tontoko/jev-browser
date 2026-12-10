import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { z } from 'zod';
import { BrowserError, JevBrowser } from '../dist/index.js';
import { ActorSessionPool, createFaultScope, formatTraceFailure, parseTrace, replayTrace } from '../dist/trace.js';
import { engine, fixtureBrowser, httpServer } from './helpers.mjs';

function makeSinglePageHtml() {
  return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Counter App</title></head>
  <body>
    <main>
      <h1 id="title">Counter</h1>
      <p id="status">idle</p>
      <p id="count">0</p>
      <input id="note" aria-label="Note" type="text" value="" />
      <button id="inc" type="button">Increment</button>
      <button id="save" type="button">Save Note</button>
      <p id="saved-note"></p>
    </main>
    <script>
      let count = 0;
      document.getElementById('inc').addEventListener('click', () => {
        count += 1;
        document.getElementById('count').textContent = String(count);
        document.getElementById('status').textContent = 'counting';
      });
      document.getElementById('save').addEventListener('click', () => {
        const val = document.getElementById('note').value;
        document.getElementById('saved-note').textContent = val;
        document.getElementById('status').textContent = 'saved';
      });
    </script>
  </body>
</html>`;
}

function makeCollaborativeServer() {
  let messages = [];
  let failWrites = false;

  const pageHtml = actor => `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Board - ${actor}</title></head>
  <body>
    <h1 id="actor">${actor}</h1>
    <p id="status">ready</p>
    <p id="count">0</p>
    <ul id="messages"></ul>
    <input id="draft" aria-label="Message" type="text" />
    <button id="post" type="button">Post</button>
    <button id="refresh" type="button">Refresh</button>
    <script>
      async function load() {
        const res = await fetch('/api/messages');
        const data = await res.json();
        document.getElementById('count').textContent = String(data.messages.length);
        const list = document.getElementById('messages');
        list.innerHTML = '';
        for (const msg of data.messages) {
          const li = document.createElement('li');
          li.textContent = msg.actor + ':' + msg.text;
          list.appendChild(li);
        }
      }
      document.getElementById('post').addEventListener('click', async () => {
        const text = document.getElementById('draft').value;
        try {
          const res = await fetch('/api/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ actor: ${JSON.stringify(actor)}, text }),
          });
          if (!res.ok) {
            document.getElementById('status').textContent = 'error:' + res.status;
            return;
          }
          document.getElementById('draft').value = '';
          document.getElementById('status').textContent = 'posted';
          await load();
        } catch {
          document.getElementById('status').textContent = 'network-error';
        }
      });
      document.getElementById('refresh').addEventListener('click', () => { void load(); });
      void load();
    </script>
  </body>
</html>`;

  return {
    reset() {
      messages = [];
      failWrites = false;
    },
    setFailWrites(value) {
      failWrites = value;
    },
    getFailWrites() {
      return failWrites;
    },
    handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/board') {
        const actor = url.searchParams.get('actor') ?? 'guest';
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(pageHtml(actor));
        return;
      }
      if (url.pathname === '/api/messages' && req.method === 'GET') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ messages }));
        return;
      }
      if (url.pathname === '/api/messages' && req.method === 'POST') {
        if (failWrites) {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: 'service unavailable' }));
          return;
        }
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          messages.push({ actor: String(parsed.actor ?? ''), text: String(parsed.text ?? '') });
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, count: messages.length }));
        });
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    },
  };
}

describe('@tontoko/jev-browser/trace offline local browser replay', () => {
  test('Flow 1: single-page trace replay with JevBrowser act, extract, run(until), native, and deterministic oracles', async () => {
    const site = await httpServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(makeSinglePageHtml());
    });
    let browser;
    let jev;
    try {
      browser = await fixtureBrowser();
      const page = await browser.newPage();
      const deterministicEngine = engine(question => {
        const entries = Object.entries(question.criteria);
        const prompt = String(question.instructions ?? '');
        if (/Increment/i.test(prompt)) {
          const hit = entries.find(([, c]) => c?.kind === 'click' && c?.target?.name === 'Increment');
          if (hit) return hit[0];
        }
        if (/Save Note/i.test(prompt)) {
          const hit = entries.find(([, c]) => c?.kind === 'click' && c?.target?.name === 'Save Note');
          if (hit) return hit[0];
        }
        const extractMatch = entries.find(([, c]) => c && typeof c === 'object' && c.value === 'release-ready');
        if (extractMatch) return extractMatch[0];
        return entries[0]?.[0] ?? '__none__';
      });
      jev = new JevBrowser({ page, engine: deterministicEngine });
      const rawJson = JSON.stringify({
        init: { count: 0, status: 'idle', savedNote: '' },
        steps: [
          { action: 'increment', kind: 'action', state: { count: 1, status: 'counting', savedNote: '' } },
          { action: 'setNote', kind: 'action', param: { text: 'release-ready' }, state: { count: 1, status: 'saved', savedNote: 'release-ready' } },
        ],
      });
      const trace = parseTrace(rawJson);

      const result = await replayTrace(trace, {
        browser: jev,
        setup: async ({ browser: b }) => {
          await b.native({ command: 'navigate', url: site.url });
        },
        actions: {
          increment: async ({ browser: b }) => {
            await b.act('Click Increment');
          },
          setNote: async ({ browser: b, page: p, step }) => {
            const text = String(step.param && typeof step.param === 'object' && !Array.isArray(step.param) ? step.param.text : '');
            await p.locator('#note').fill(text);
            const runRes = await b.run('Click Save Note', {
              maxSteps: 2,
              until: async currentPage => (await currentPage.locator('#saved-note').textContent()) === text,
            });
            assert.equal(runRes.status, 'complete');
          },
        },
        observe: async ({ browser: b, page: p, phase }) => {
          const count = Number(await p.locator('#count').textContent());
          const status = (await p.locator('#status').textContent()) ?? '';
          let savedNote = (await p.locator('#saved-note').textContent()) ?? '';
          if (phase === 'step' && status === 'saved') {
            const extracted = await b.extract('Saved note text', z.object({ savedNote: z.string() }), { scope: '#saved-note' });
            savedNote = extracted.data.savedNote;
          }
          return { count, status, savedNote };
        },
        verify: async ({ page: p, expectedState }) => {
          const exp = expectedState;
          const domCount = Number(await p.locator('#count').textContent());
          assert.equal(domCount, exp.count);
        },
      });

      assert.equal(result.ok, true, result.ok ? '' : result.formattedFailure);
      assert.equal(result.stepCount, 2);
      assert.equal(result.completedSteps.length, 2);
      assert.equal(result.completedSteps[0]?.action, 'increment');
      assert.equal(result.completedSteps[1]?.action, 'setNote');
    } finally {
      await jev?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('Flow 2: multi-tab two-actor replay via actors map and actorResolver without page lease conflicts', async () => {
    const collab = makeCollaborativeServer();
    const site = await httpServer(collab.handler);
    let browser;
    let context;
    let alice;
    let bob;
    try {
      browser = await fixtureBrowser();
      context = await browser.newContext();
      const alicePage = await context.newPage();
      const bobPage = await context.newPage();
      alice = new JevBrowser({ page: alicePage });
      bob = new JevBrowser({ page: bobPage });
      const trace = parseTrace({
        init: { count: 0 },
        steps: [
          { action: 'post', kind: 'action', actor: 'alice', param: { text: 'hello-bob' }, state: { count: 1, last: 'alice:hello-bob' } },
          { action: 'refresh', kind: 'action', actor: 'bob', state: { count: 1, last: 'alice:hello-bob' } },
          { action: 'post', kind: 'action', actor: 'bob', param: { text: 'ack-alice' }, state: { count: 2, last: 'bob:ack-alice' } },
          { action: 'refresh', kind: 'action', actor: 'alice', state: { count: 2, last: 'bob:ack-alice' } },
        ],
      });

      const observeBoard = async ({ page }) => {
        const count = Number(await page.locator('#count').textContent());
        const items = await page.locator('#messages li').allTextContents();
        return items.length > 0 ? { count, last: items[items.length - 1] } : { count };
      };

      const actions = {
        post: async ({ page, step }) => {
          const text = String(step.param && typeof step.param === 'object' && !Array.isArray(step.param) ? step.param.text : '');
          await page.locator('#draft').fill(text);
          await page.locator('#post').click();
          await page.waitForFunction(() => document.getElementById('status')?.textContent === 'posted');
        },
        refresh: async ({ page, step }) => {
          const expectedCount = step.state && typeof step.state === 'object' && !Array.isArray(step.state) ? Number(step.state.count) : 0;
          await page.locator('#refresh').click();
          await page.waitForFunction(
            target => Number(document.getElementById('count')?.textContent) === target,
            expectedCount,
          );
        },
      };

      // Run 1: explicit `actors` map
      const mapResult = await replayTrace(trace, {
        actors: { alice, bob },
        defaultActor: 'alice',
        setup: async ({ actors }) => {
          await actors.alice.native({ command: 'navigate', url: `${site.url}/board?actor=alice` });
          await actors.bob.native({ command: 'navigate', url: `${site.url}/board?actor=bob` });
        },
        actions,
        observe: observeBoard,
      });

      assert.equal(mapResult.ok, true, mapResult.ok ? '' : mapResult.formattedFailure);
      assert.deepEqual(mapResult.completedSteps.map(s => s.actor), ['alice', 'bob', 'bob', 'alice']);

      // Run 2: `actorResolver` callback
      collab.reset();
      const resolvedActors = [];
      const resolverResult = await replayTrace(trace, {
        actors: { alice, bob },
        defaultActor: 'alice',
        actorResolver: actor => {
          resolvedActors.push(actor);
          return actor === 'bob' ? bob : alice;
        },
        setup: async ({ actors }) => {
          await actors.alice.native({ command: 'navigate', url: `${site.url}/board?actor=alice` });
          await actors.bob.native({ command: 'navigate', url: `${site.url}/board?actor=bob` });
        },
        actions,
        observe: observeBoard,
      });

      assert.equal(resolverResult.ok, true, resolverResult.ok ? '' : resolverResult.formattedFailure);
      assert.ok(resolvedActors.includes('alice') && resolvedActors.includes('bob'));
    } finally {
      await alice?.close();
      await bob?.close();
      await context?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('Flow 3: environment steps and trace.fault hooks run teardown callbacks in LIFO order inside finally on pass and fail', async () => {
    const collab = makeCollaborativeServer();
    const site = await httpServer(collab.handler);
    let browser;
    let jev;
    try {
      browser = await fixtureBrowser();
      const page = await browser.newPage();
      jev = new JevBrowser({ page });
      const cleanupOrder = [];
      const trace = parseTrace({
        init: { status: 'ready', count: 0 },
        fault: { name: 'abort-posts', pattern: '**/api/messages' },
        steps: [
          { action: 'post', kind: 'action', param: { text: 'blocked-by-route' }, state: { status: 'network-error', count: 0 } },
          { action: 'enable-server-503', kind: 'environment', state: { status: 'network-error', count: 0 } },
        ],
      });

      const routeHandler = async route => {
        if (route.request().method() === 'POST') {
          await route.abort('failed');
          return;
        }
        await route.continue();
      };

      const passResult = await replayTrace(trace, {
        browser: jev,
        setup: async ({ browser: b }) => {
          await b.native({ command: 'navigate', url: `${site.url}/board?actor=alice` });
        },
        faults: {
          'abort-posts': async ({ page: p }) => {
            await p.route('**/api/messages', routeHandler);
            return async () => {
              await p.unroute('**/api/messages', routeHandler);
              cleanupOrder.push('fault:abort-posts');
            };
          },
        },
        environment: {
          'enable-server-503': async () => {
            collab.setFailWrites(true);
            return () => {
              collab.setFailWrites(false);
              cleanupOrder.push('env:enable-server-503');
            };
          },
        },
        actions: {
          post: async ({ page: p, step }) => {
            const text = String(step.param && typeof step.param === 'object' && !Array.isArray(step.param) ? step.param.text : '');
            await p.locator('#draft').fill(text);
            await p.locator('#post').click();
            await p.waitForFunction(() => document.getElementById('status')?.textContent === 'network-error');
          },
        },
        observe: async ({ page: p }) => ({
          status: (await p.locator('#status').textContent()) ?? '',
          count: Number(await p.locator('#count').textContent()),
        }),
      });

      assert.equal(passResult.ok, true, passResult.ok ? '' : passResult.formattedFailure);
      assert.equal(passResult.cleanupCount, 2);
      assert.deepEqual(cleanupOrder, ['env:enable-server-503', 'fault:abort-posts']);
      assert.equal(collab.getFailWrites(), false);

      // Verify cleanups ALSO run on mid-trace failure
      cleanupOrder.length = 0;
      const failTrace = parseTrace({
        init: { status: 'ready', count: 0 },
        fault: 'abort-posts',
        steps: [
          { action: 'post', kind: 'action', param: { text: 'will-mismatch' }, state: { status: 'posted', count: 1 } },
        ],
      });
      const failResult = await replayTrace(failTrace, {
        browser: jev,
        setup: async ({ browser: b }) => {
          await b.native({ command: 'navigate', url: `${site.url}/board?actor=alice` });
        },
        faults: {
          'abort-posts': async ({ page: p }) => {
            await p.route('**/api/messages', routeHandler);
            return async () => {
              await p.unroute('**/api/messages', routeHandler);
              cleanupOrder.push('fault:abort-posts-after-fail');
            };
          },
        },
        actions: {
          post: async ({ page: p }) => {
            await p.locator('#draft').fill('test');
            await p.locator('#post').click();
            await p.waitForFunction(() => document.getElementById('status')?.textContent === 'network-error');
          },
        },
        observe: async ({ page: p }) => ({
          status: (await p.locator('#status').textContent()) ?? '',
          count: Number(await p.locator('#count').textContent()),
        }),
      });

      assert.equal(failResult.ok, false);
      assert.deepEqual(cleanupOrder, ['fault:abort-posts-after-fail']);
      assert.equal(failResult.cleanupCount, 1);
    } finally {
      await jev?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('Flow 4: post-step oracle mismatch emits structured, redacted diagnostics and supports throwOnFailure', async () => {
    const site = await httpServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(makeSinglePageHtml());
    });
    let browser;
    let jev;
    try {
      browser = await fixtureBrowser();
      const page = await browser.newPage();
      jev = new JevBrowser({ page });
      const secretToken = 'sk-live-superSecretTraceToken987654321';
      const trace = parseTrace({
        init: { count: 0, status: 'idle' },
        steps: [
          { action: 'increment', kind: 'action', actor: 'editor', state: { count: 1, status: 'counting' } },
          {
            action: 'increment',
            kind: 'action',
            actor: 'editor',
            param: { auth: secretToken },
            state: { count: 99, status: 'completed' },
          },
        ],
      });

      const adapter = {
        actors: { editor: jev },
        defaultActor: 'editor',
        setup: async ({ actors }) => {
          await actors.editor.native({ command: 'navigate', url: `${site.url}/workspace?token=${secretToken}#frag` });
        },
        actions: {
          increment: async ({ page: p }) => {
            await p.locator('#inc').click();
          },
        },
        observe: async ({ page: p }) => ({
          count: Number(await p.locator('#count').textContent()),
          status: (await p.locator('#status').textContent()) ?? '',
        }),
      };

      const res = await replayTrace(trace, adapter);
      assert.equal(res.ok, false);
      assert.equal(res.failure.phase, 'oracle');
      assert.equal(res.failure.stepIndex, 1);
      assert.equal(res.failure.action, 'increment');
      assert.equal(res.failure.kind, 'action');
      assert.equal(res.failure.actor, 'editor');
      assert.deepEqual(res.failure.expectedState, { count: 99, status: 'completed' });
      assert.deepEqual(res.failure.observedState, { count: 2, status: 'counting' });
      assert.equal(res.failure.diffs.length, 2);
      assert.equal(res.failure.completedSteps.length, 1);
      assert.equal(res.failure.completedSteps[0]?.index, 0);

      // URLs must strip query string & fragment; secrets must never appear
      assert.equal(res.failure.url, `${site.url}/workspace`);
      assert.equal(JSON.stringify(res.failure).includes(secretToken), false);
      assert.equal(res.formattedFailure.includes(secretToken), false);
      assert.equal(formatTraceFailure(res.failure).includes('count (mismatch)'), true);
      assert.equal(res.formattedFailure.includes('Completed prefix (1): [0] action:increment@editor'), true);

      // throwOnFailure throws BrowserError('ASSERTION_FAILED')
      await assert.rejects(
        () => replayTrace(trace, adapter, { throwOnFailure: true }),
        err => err instanceof BrowserError && err.code === 'ASSERTION_FAILED' && !err.message.includes(secretToken),
      );
    } finally {
      await jev?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('Flow 5: ActorSessionPool + faultScope.routePage replay multi-actor traces with guaranteed LIFO route teardown', async () => {
    let pingHits = 0;
    const site = await httpServer((req, res) => {
      if (req.url === '/api/ping') {
        pingHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hits: pingHits }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><body>
          <button id="ping" type="button">Ping</button>
          <p id="ping-result">idle</p>
          <script>
            document.getElementById('ping').addEventListener('click', async () => {
              const r = await fetch('/api/ping');
              document.getElementById('ping-result').textContent = r.ok ? 'ok' : 'err:' + r.status;
            });
          </script>
        </body></html>`,
      );
    });
    let browser;
    let pool;
    try {
      browser = await fixtureBrowser();
      pool = new ActorSessionPool({
        mode: 'isolated-context',
        browser,
        onActorCreated: async ({ page }) => {
          await page.goto(site.url, { waitUntil: 'domcontentloaded' });
        },
      });
      const order = [];
      const trace = {
        init: { ready: true },
        fault: 'outage',
        steps: [
          { action: 'ping', kind: 'action', actor: 'alice', state: { text: 'err:503' } },
          { action: 'ping', kind: 'action', actor: 'bob', state: { text: 'ok' } },
        ],
      };

      const res = await replayTrace(trace, {
        actorPool: pool,
        defaultActor: 'alice',
        setup: async () => {
          await pool.acquire('alice');
        },
        faults: {
          outage: async ({ browser: aliceBrowser, faultScope }) => {
            assert.ok(aliceBrowser);
            await faultScope.routePage(aliceBrowser.page, '**/api/ping', async route => {
              await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
            });
            faultScope.addDisposer(() => {
              order.push('custom-disposer');
            }, 'custom');
            return () => {
              order.push('returned-teardown');
            };
          },
        },
        actions: {
          ping: async ({ page }) => {
            await page.locator('#ping').click();
            await page.waitForFunction(() => document.getElementById('ping-result')?.textContent !== 'idle');
          },
        },
        observe: async ({ phase, page }) => {
          if (phase === 'init') return { ready: true };
          return { text: (await page.locator('#ping-result').textContent()) ?? '' };
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.cleanupCount, 3);
      assert.deepEqual(order, ['returned-teardown', 'custom-disposer']);

      // Verify faultScope removed the 503 route from alice's page after replay
      const alice = pool.get('alice');
      assert.ok(alice);
      await alice.page.locator('#ping').click();
      await alice.page.waitForFunction(() => document.getElementById('ping-result')?.textContent === 'ok');
      assert.ok(pingHits >= 2);

      // Verify standalone createFaultScope is idempotent and rejects post-dispose registration
      const standalone = createFaultScope();
      const disposal = await standalone.dispose();
      assert.equal(disposal.status, 'clean');
      assert.equal(standalone.disposed, true);
      assert.throws(() => standalone.addDisposer(() => undefined), err => err instanceof BrowserError && err.code === 'CLOSED');
    } finally {
      await pool?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('Flow 6: prototype keys fail closed, init actor resolution returns structured failure, and undefined diffs format cleanly', async () => {
    const protoAction = await replayTrace(
      { init: {}, steps: [{ action: 'toString', kind: 'action' }] },
      { browser: /** @type {any} */ ({ page: { url: () => 'about:blank' } }), actions: {} },
    );
    assert.equal(protoAction.ok, false);
    assert.equal(protoAction.failure.phase, 'action');
    assert.match(protoAction.failure.message, /No action handler registered for "toString"/);

    const protoEnv = await replayTrace(
      { init: {}, steps: [{ action: 'valueOf', kind: 'environment' }] },
      { actions: {}, environment: {} },
    );
    assert.equal(protoEnv.ok, false);
    assert.equal(protoEnv.failure.phase, 'environment');
    assert.match(protoEnv.failure.message, /No environment handler registered for "valueOf"/);

    const protoFault = await replayTrace(
      { init: {}, fault: 'toString', steps: [] },
      { actions: {}, faults: {} },
    );
    assert.equal(protoFault.ok, false);
    assert.equal(protoFault.failure.phase, 'fault');
    assert.match(protoFault.failure.message, /No fault handler registered for fault "toString"/);

    const initFailure = await replayTrace(
      { init: {}, steps: [] },
      {
        defaultActor: 'missing',
        actions: {},
        actorResolver: async () => {
          throw new Error('boom sk-proj-abc123DEF456ghi789JKL012');
        },
      },
    );
    assert.equal(initFailure.ok, false);
    assert.equal(initFailure.failure.phase, 'init');
    assert.equal(initFailure.formattedFailure.includes('sk-proj-abc123DEF456ghi789JKL012'), false);

    const missingFieldFailure = await replayTrace(
      { init: { a: 1, b: 2 }, steps: [] },
      { actions: {}, observe: () => ({ a: 1, c: 3 }) },
    );
    assert.equal(missingFieldFailure.ok, false);
    assert.equal(missingFieldFailure.formattedFailure.includes('[Unserializable]'), false);
    assert.match(missingFieldFailure.formattedFailure, /b \(missing\): expected=2 observed=undefined/);
    assert.match(missingFieldFailure.formattedFailure, /c \(unexpected\): expected=undefined observed=3/);
  });
});
