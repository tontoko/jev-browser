import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { z } from 'zod';
import { BrowserError, JevBrowser } from '../dist/index.js';
import { formatTraceFailure, parseTrace, replayTrace } from '../dist/trace.js';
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
});
