import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  test('Flow 7: replayTrace and ActorSessionPool.replayTrace share trimmed routing, param.actor fallback, and strict validation', async () => {
    const site = await httpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const role = url.searchParams.get('role') ?? 'none';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body><h1 id="who">${role}</h1></body></html>`);
    });
    let browser;
    let poolA;
    let poolB;
    try {
      browser = await fixtureBrowser();
      const makePool = () =>
        new ActorSessionPool({
          mode: 'isolated-context',
          browser,
          defaultActorId: ' fallback ',
          onActorCreated: async ({ actorId, page }) => {
            await page.goto(`${site.url}/?role=${encodeURIComponent(actorId)}`, { waitUntil: 'domcontentloaded' });
          },
        });
      poolA = makePool();
      poolB = makePool();

      const trace = {
        init: { ok: true },
        steps: [
          { action: 'read', kind: 'action', actor: ' alice ' },
          { action: 'read', kind: 'action', param: { actor: ' bob ' } },
          { action: 'read', kind: 'action' },
        ],
      };

      const poolLog = [];
      const poolOutcomes = await poolA.replayTrace(trace, async ({ actorId, session }) => {
        const text = (await session.page.locator('#who').textContent()) ?? '';
        poolLog.push([actorId, text]);
        return text;
      });

      const runnerLog = [];
      const runnerRes = await replayTrace(trace, {
        actorPool: poolB,
        actions: {
          read: async ({ actor, page }) => {
            const text = (await page.locator('#who').textContent()) ?? '';
            runnerLog.push([actor, text]);
          },
        },
        observe: () => ({ ok: true }),
      });

      assert.equal(runnerRes.ok, true, runnerRes.ok ? '' : runnerRes.formattedFailure);
      const expected = [
        ['alice', 'alice'],
        ['bob', 'bob'],
        ['fallback', 'fallback'],
      ];
      assert.deepEqual(poolLog, expected);
      assert.deepEqual(runnerLog, expected);
      assert.deepEqual(poolOutcomes.map(o => [o.actorId, o.result]), expected);
      assert.equal(poolA.has('  alice  '), true);
      assert.equal(poolA.get('  bob  ')?.actorId, 'bob');
      assert.equal(poolA.has('   '), false);
      assert.equal(poolA.get('   '), undefined);

      // ActorSessionPool.replayTrace must reject malformed traces and bogus step kinds with INVALID_ARGUMENT
      for (const badTrace of [
        null,
        { init: {}, steps: [{ action: 'x', kind: 'bogus' }] },
        { init: {}, steps: [{ action: 'x', kind: 'action', unknownField: 1 }] },
      ]) {
        await assert.rejects(
          () => poolA.replayTrace(badTrace, () => undefined),
          err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
        );
      }
    } finally {
      await poolA?.close();
      await poolB?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('Flow 8: actorPool + defaultActor skips eager allocation on optional phases and throws TAB_CLOSED on closed bound pages', async () => {
    let browser;
    let pool;
    try {
      browser = await fixtureBrowser();
      pool = new ActorSessionPool({ mode: 'isolated-context', browser });

      // Optional phases (init, fault, environment) must NOT eagerly allocate defaultActor
      const envTrace = {
        init: { ready: true },
        fault: 'noop-fault',
        steps: [{ action: 'noop-env', kind: 'environment', state: { ready: true } }],
      };
      const envRes = await replayTrace(envTrace, {
        actorPool: pool,
        defaultActor: 'lazy-default',
        faults: {
          'noop-fault': ({ browser: b }) => {
            assert.equal(b, undefined);
          },
        },
        environment: {
          'noop-env': ({ browser: b }) => {
            assert.equal(b, undefined);
          },
        },
        actions: {},
        observe: ({ browser: b }) => {
          assert.equal(b, undefined);
          return { ready: true };
        },
      });
      assert.equal(envRes.ok, true, envRes.ok ? '' : envRes.formattedFailure);
      assert.equal(pool.size, 0, 'optional phases must not allocate unused actor sessions');

      // Existing bound session with closed page must fail fast with TAB_CLOSED
      const session = await pool.acquire('lazy-default');
      await session.page.close();
      await assert.rejects(
        () =>
          replayTrace(envTrace, {
            actorPool: pool,
            defaultActor: 'lazy-default',
            faults: { 'noop-fault': () => undefined },
            environment: { 'noop-env': () => undefined },
            actions: {},
          }),
        err => err instanceof BrowserError && err.code === 'TAB_CLOSED',
      );
    } finally {
      await pool?.close();
      await browser?.close();
    }
  });

  test('Flow 9: setting both adapter.actors and adapter.actorPool fails at runtime and TypeScript compile time', async () => {
    let browser;
    let pool;
    const tempDir = mkdtempSync(join(tmpdir(), 'jev-mutual-excl-'));
    try {
      browser = await fixtureBrowser();
      const page = await browser.newPage();
      const jev = new JevBrowser({ page });
      pool = new ActorSessionPool({ mode: 'single', browser: jev });

      await assert.rejects(
        () =>
          replayTrace(
            { init: {}, steps: [] },
            /** @type {any} */ ({ actors: { a: jev }, actorPool: pool, actions: {} }),
          ),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
      );

      // Verify TypeScript rejects specifying both actors and actorPool
      const checkFile = join(tempDir, 'bad-adapter.ts');
      writeFileSync(
        checkFile,
        `import type { JevBrowser } from '${join(process.cwd(), 'dist', 'index.js').replaceAll('\\', '/')}';
import { replayTrace, type ActorSessionPool } from '${join(process.cwd(), 'dist', 'trace.js').replaceAll('\\', '/')}';
export function bad(jev: JevBrowser, pool: ActorSessionPool) {
  return replayTrace({ init: {}, steps: [] }, { actors: { a: jev }, actorPool: pool, actions: {} });
}
`,
      );
      const tscBin = join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc');
      let compileFailed = false;
      try {
        execFileSync(process.execPath, [tscBin, '--noEmit', '--strict', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', checkFile], {
          stdio: 'pipe',
        });
      } catch {
        compileFailed = true;
      }
      assert.equal(compileFailed, true, 'TypeScript must reject adapter with both actors and actorPool');
      await jev.close();
    } finally {
      await pool?.close();
      await browser?.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
