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
      { allowUnverifiedReplay: true },
    );
    assert.equal(protoAction.ok, false);
    assert.equal(protoAction.failure.phase, 'action');
    assert.match(protoAction.failure.message, /No action handler registered for "toString"/);

    const protoEnv = await replayTrace(
      { init: {}, steps: [{ action: 'valueOf', kind: 'environment' }] },
      { actions: {}, environment: {} },
      { allowUnverifiedReplay: true },
    );
    assert.equal(protoEnv.ok, false);
    assert.equal(protoEnv.failure.phase, 'environment');
    assert.match(protoEnv.failure.message, /No environment handler registered for "valueOf"/);

    const protoFault = await replayTrace(
      { init: {}, fault: 'toString', steps: [] },
      { actions: {}, faults: {} },
      { allowUnverifiedReplay: true },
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
      { allowUnverifiedReplay: true },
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

  test('Flow 7: missing oracles reject by default and require explicit allowUnverifiedReplay opt-out', async () => {
    const trace = parseTrace({ init: { count: 0 }, steps: [] });

    await assert.rejects(
      () => replayTrace(trace, /** @type {any} */ ({ actions: {} })),
      err =>
        err instanceof BrowserError &&
        err.code === 'INVALID_ARGUMENT' &&
        /observe.*verify/i.test(err.message) &&
        /allowUnverifiedReplay/.test(err.message),
    );

    await assert.rejects(
      () => replayTrace(trace, /** @type {any} */ ({ actions: {} }), { allowUnverifiedReplay: false }),
      err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
    );

    await assert.rejects(
      () => replayTrace(trace, /** @type {any} */ ({ actions: {}, observe: 'not-a-fn' })),
      err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
    );

    await assert.rejects(
      () => replayTrace(trace, /** @type {any} */ ({ actions: {}, verify: 123 })),
      err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
    );

    const optedOut = await replayTrace(trace, { actions: {} }, { allowUnverifiedReplay: true });
    assert.equal(optedOut.ok, true);
  });

  test('Flow 8: non-boolean or malformed verify verdicts and observe-only unverified steps fail closed', async () => {
    const trace = parseTrace({ init: { count: 0 }, steps: [] });
    const badVerdicts = [{ ok: 0 }, { ok: null }, { ok: 'false' }, {}, null, false, 0, 'ok', []];

    for (const badVerdict of badVerdicts) {
      const res = await replayTrace(trace, {
        actions: {},
        verify: () => /** @type {any} */ (badVerdict),
      });
      assert.equal(res.ok, false, `expected failure for verdict ${JSON.stringify(badVerdict)}`);
      assert.equal(res.failure.phase, 'oracle');
      assert.match(res.failure.message, /invalid verdict/i);
    }

    const okVoid = await replayTrace(trace, {
      actions: {},
      verify: () => undefined,
    });
    assert.equal(okVoid.ok, true);

    const okBool = await replayTrace(trace, {
      actions: {},
      verify: () => ({ ok: true }),
    });
    assert.equal(okBool.ok, true);

    const missingStateTrace = parseTrace({
      init: { count: 0 },
      steps: [{ action: 'noop', kind: 'environment' }],
    });

    const observeOnlyFail = await replayTrace(missingStateTrace, {
      actions: {},
      environment: { noop: () => undefined },
      observe: () => ({ count: 0 }),
    });
    assert.equal(observeOnlyFail.ok, false);
    assert.equal(observeOnlyFail.failure.phase, 'oracle');
    assert.equal(observeOnlyFail.failure.stepIndex, 0);
    assert.match(observeOnlyFail.failure.message, /step\.state/);

    const observeWithVerifyPass = await replayTrace(missingStateTrace, {
      actions: {},
      environment: { noop: () => undefined },
      observe: () => ({ count: 0 }),
      verify: () => ({ ok: true }),
    });
    assert.equal(observeWithVerifyPass.ok, true);

    const observeOptOutPass = await replayTrace(
      missingStateTrace,
      {
        actions: {},
        environment: { noop: () => undefined },
        observe: () => ({ count: 0 }),
      },
      { allowUnverifiedReplay: true },
    );
    assert.equal(observeOptOutPass.ok, true);
  });

  test('Flow 9: single-browser mode rejects mismatched named actors and preserves secret redaction on local Playwright fixture', async () => {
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

      const multiActorTrace = parseTrace({
        init: { count: 0 },
        steps: [
          { action: 'increment', kind: 'action', actor: 'alice', state: { count: 1 } },
          { action: 'increment', kind: 'action', actor: 'bob', state: { count: 2 } },
        ],
      });

      const observeCount = async ({ page: p }) => ({
        count: Number(await p.locator('#count').textContent()),
      });
      const actions = {
        increment: async ({ page: p }) => {
          await p.locator('#inc').click();
        },
      };

      // Without defaultActor, even the first named actor fails closed
      const noDefaultRes = await replayTrace(multiActorTrace, {
        browser: jev,
        setup: async ({ browser: b }) => {
          await b.native({ command: 'navigate', url: site.url });
        },
        actions,
        observe: observeCount,
      });
      assert.equal(noDefaultRes.ok, false);
      assert.equal(noDefaultRes.failure.phase, 'action');
      assert.equal(noDefaultRes.failure.stepIndex, 0);
      assert.equal(noDefaultRes.failure.actor, 'alice');
      assert.match(noDefaultRes.failure.message, /Actor "alice" is not registered/);
      assert.match(noDefaultRes.failure.message, /actors.*actorPool.*actorResolver/);

      // With defaultActor: 'alice', step 0 (alice) succeeds and step 1 (bob) fails closed
      const mismatchRes = await replayTrace(multiActorTrace, {
        browser: jev,
        defaultActor: 'alice',
        setup: async ({ browser: b }) => {
          await b.native({ command: 'navigate', url: site.url });
        },
        actions,
        observe: observeCount,
      });
      assert.equal(mismatchRes.ok, false);
      assert.equal(mismatchRes.failure.phase, 'action');
      assert.equal(mismatchRes.failure.stepIndex, 1);
      assert.equal(mismatchRes.failure.actor, 'bob');
      assert.equal(mismatchRes.completedSteps.length, 1);
      assert.equal(mismatchRes.completedSteps[0]?.actor, 'alice');
      assert.match(mismatchRes.failure.message, /Actor "bob" is not registered/);
      assert.match(mismatchRes.failure.message, /defaultActor "alice"/);
      assert.match(mismatchRes.failure.message, /actors.*actorPool.*actorResolver/);

      // Environment steps with a mismatched actor also fail closed and redact secrets in actor names
      const secretActor = 'sk-proj-abc123DEF456ghi789JKL012';
      const envMismatchRes = await replayTrace(
        parseTrace({
          init: { count: 0 },
          steps: [{ action: 'toggle', kind: 'environment', actor: secretActor, state: { count: 0 } }],
        }),
        {
          browser: jev,
          defaultActor: 'alice',
          setup: async ({ browser: b }) => {
            await b.native({ command: 'navigate', url: site.url });
          },
          actions,
          environment: { toggle: () => undefined },
          observe: observeCount,
        },
      );
      assert.equal(envMismatchRes.ok, false);
      assert.equal(envMismatchRes.failure.phase, 'environment');
      assert.equal(envMismatchRes.formattedFailure.includes(secretActor), false);
      assert.equal(JSON.stringify(envMismatchRes).includes(secretActor), false);
    } finally {
      await jev?.close();
      await browser?.close();
      await site.close();
    }
  });
});
