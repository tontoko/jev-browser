import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BrowserError, JevBrowser } from '../dist/index.js';
import { ActorSessionPool, createFaultScope, formatTraceFailure, parseTrace, replayTrace } from '../dist/trace.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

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

describe('@tontoko/jev-browser/trace diagnostics, pool, and fail-closed checks', () => {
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

  test('Flow 7: replayTrace sanitizes top-level completedSteps and cleanupErrors on passing and failing replays', async () => {
    const bearer = 'Bearer trace_secret_bearer_123456789';
    const apiKey = 'sk-proj-traceSecretKey1234567890abcd';
    const ghPat = 'ghp_traceSecretToken1234567890abcdef';
    const tokHdr = 'Authorization: Token trace_drf_token_987654';
    const allSecrets = [bearer, apiKey, ghPat, 'trace_drf_token_987654', 'raw-tok', 'raw-sess', 'raw-id', 'raw-auth', 'raw-csrf', 'frag_tok_123'];

    const makeMockBrowser = () => /** @type {any} */ ({
      isClosed: false,
      page: { isClosed: () => false, url: () => 'https://app.example.test/cb#access_token=frag_tok_123&id_token=raw-id' },
    });

    const passRes = await replayTrace(
      {
        init: { ok: true },
        steps: [
          {
            action: `step-${apiKey}`,
            kind: 'action',
            actor: `actor-${ghPat}`,
            param: {
              header: tokHdr,
              bearer,
              token: 'raw-tok',
              session_token: 'raw-sess',
              id_token: 'raw-id',
              auth_token: 'raw-auth',
              x_csrf_token: 'raw-csrf',
            },
          },
        ],
      },
      {
        actors: { [`actor-${ghPat}`]: makeMockBrowser() },
        actions: { [`step-${apiKey}`]: async () => undefined },
      },
    );
    assert.equal(passRes.ok, true);
    assert.equal(passRes.completedSteps.length, 1);
    const passJson = JSON.stringify(passRes);
    for (const s of allSecrets) {
      assert.equal(passJson.includes(s), false, `passing replayTrace leaked ${s}`);
    }
    assert.equal(passRes.completedSteps[0]?.url, 'https://app.example.test/cb');

    const failRes = await replayTrace(
      {
        init: { ok: true },
        fault: 'inject',
        steps: [
          { action: `ok-${bearer}`, kind: 'action', actor: `u-${apiKey}`, param: { sessionToken: 'raw-sess', note: ghPat } },
          { action: 'boom', kind: 'action', actor: `u-${apiKey}` },
        ],
      },
      {
        actors: { [`u-${apiKey}`]: makeMockBrowser() },
        faults: {
          inject: async () => () => {
            throw new Error(`cleanup failed: ${bearer} ${apiKey} ${tokHdr}`);
          },
        },
        actions: {
          [`ok-${bearer}`]: async () => undefined,
          boom: async () => {
            throw new Error(`action failed: ${ghPat}`);
          },
        },
      },
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.completedSteps.length, 1);
    assert.equal(failRes.cleanupErrors?.length, 1);
    const failJson = JSON.stringify(failRes);
    for (const s of [bearer, apiKey, ghPat, 'trace_drf_token_987654', 'raw-sess', 'frag_tok_123']) {
      assert.equal(failJson.includes(s), false, `failing replayTrace leaked ${s}`);
    }
  });
});
