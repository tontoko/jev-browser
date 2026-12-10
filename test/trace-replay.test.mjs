import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { z } from 'zod';
import { JevBrowser } from '../dist/index.js';
import {
  createFaultScope,
  replayTrace,
  validateOracleCheck,
  validateTrace,
} from '../dist/trace.js';
import { engine, fixtureBrowser, httpServer } from './helpers.mjs';

function makeWorkflowServer() {
  let sharedState = { status: 'idle', count: 0, note: 'initial' };
  const server = httpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/state' && req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(sharedState));
      return;
    }
    if (url.pathname === '/api/increment' && req.method === 'POST') {
      sharedState = {
        status: 'updated',
        count: sharedState.count + 1,
        note: `count-${sharedState.count + 1}`,
      };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(sharedState));
      return;
    }
    if (url.pathname === '/api/reset' && req.method === 'POST') {
      sharedState = { status: 'idle', count: 0, note: 'initial' };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(sharedState));
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html>
<html>
  <head><title>Trace Fixture</title></head>
  <body>
    <main>
      <h1 id="status">${sharedState.status}</h1>
      <p id="count">${sharedState.count}</p>
      <p id="note">${sharedState.note}</p>
      <p id="error"></p>
      <button id="inc" type="button">Increment</button>
      <button id="refresh" type="button">Refresh</button>
    </main>
    <script>
      async function render(data) {
        document.querySelector('#status').textContent = data.status;
        document.querySelector('#count').textContent = String(data.count);
        document.querySelector('#note').textContent = data.note;
        document.querySelector('#error').textContent = '';
      }
      document.querySelector('#inc').addEventListener('click', async () => {
        try {
          const resp = await fetch('/api/increment', { method: 'POST' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          await render(await resp.json());
        } catch (err) {
          document.querySelector('#error').textContent = 'offline:' + err.message;
        }
      });
      document.querySelector('#refresh').addEventListener('click', async () => {
        try {
          const resp = await fetch('/api/state');
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          await render(await resp.json());
        } catch (err) {
          document.querySelector('#error').textContent = 'offline:' + err.message;
        }
      });
    </script>
  </body>
</html>`);
  });
  return {
    server,
    reset() {
      sharedState = { status: 'idle', count: 0, note: 'initial' };
    },
  };
}

function deterministicWorkflowEngine() {
  return engine((question, request, name) => {
    const task = String(request.state?.task ?? '');
    if (name.startsWith('f')) {
      return candidate => {
        if (!candidate || typeof candidate !== 'object') return false;
        if (question.instructions.includes('"status"')) return candidate.value === 'idle' || candidate.value === 'updated';
        if (question.instructions.includes('"count"')) return typeof candidate.value === 'number';
        return false;
      };
    }
    if (task.includes('Increment')) {
      return candidate => candidate?.kind === 'click' && JSON.stringify(candidate).includes('Increment');
    }
    if (task.includes('Refresh')) {
      return candidate => candidate?.kind === 'click' && JSON.stringify(candidate).includes('Refresh');
    }
    return () => false;
  });
}

describe('Dedicated @tontoko/jev-browser/trace replay subpath', () => {
  test('replays a single-page trace with native-assert, playwright, until, and extract oracles offline', async () => {
    const fixture = makeWorkflowServer();
    const site = await fixture.server;
    let browser;
    let context;
    let core;
    try {
      browser = await fixtureBrowser();
      context = await browser.newContext();
      const page = await context.newPage();
      core = new JevBrowser({ page, engine: deterministicWorkflowEngine() });

      const trace = {
        init: { url: site.url, expectedCount: 0, expectedStatus: 'idle' },
        steps: [
          { action: 'increment', kind: 'action', param: { expectedCount: 1 } },
          { action: 'increment', kind: 'action', param: { expectedCount: 2 } },
        ],
      };

      const result = await replayTrace(trace, {
        browser: core,
        onInit: async ({ init, page: p }) => {
          await p.goto(init.url, { waitUntil: 'domcontentloaded' });
        },
        actions: {
          increment: async ({ browser: b }) => {
            await b.act('Click Increment');
          },
        },
        oracles: ({ phase, step, trace: t }) => {
          const expectedCount = phase === 'init' ? t.init.expectedCount : step.param.expectedCount;
          const expectedStatus = phase === 'init' ? t.init.expectedStatus : 'updated';
          return [
            {
              kind: 'until',
              name: 'count-settled',
              expected: String(expectedCount),
              check: async p => (await p.locator('#count').textContent()) === String(expectedCount),
              observe: async ({ page: p }) => p.locator('#count').textContent(),
            },
            {
              kind: 'native-assert',
              name: 'status-text',
              assertion: { target: '#status', property: 'text', expected: expectedStatus },
            },
            {
              kind: 'playwright-assert',
              name: 'no-error-banner',
              expected: '',
              assert: async ({ page: p }) => {
                assert.equal(await p.locator('#error').textContent(), '');
              },
            },
            {
              kind: 'extract',
              name: 'extracted-state',
              instruction: 'Extract workflow status and count',
              schema: z.object({ status: z.enum(['idle', 'updated']), count: z.number() }),
              options: { scope: 'main' },
              expected: { status: expectedStatus, count: expectedCount },
            },
          ];
        },
      });

      assert.equal(result.status, 'passed');
      assert.equal(result.totalSteps, 2);
      assert.equal(result.completedSteps, 2);
      assert.equal(result.init.status, 'passed');
      assert.equal(result.init.oracles.length, 4);
      assert.equal(result.steps.length, 2);
      assert.equal(result.steps[0].oracles.every(o => o.passed), true);
      assert.equal(result.steps[1].oracles.every(o => o.passed), true);
      assert.equal(result.cleanup.status, 'clean');
      assert.equal(result.cleanup.total, 0);
    } finally {
      await core?.close();
      await context?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('fails on the exact diverging stepIndex with redacted expected vs observed diagnostics', async () => {
    const fixture = makeWorkflowServer();
    const site = await fixture.server;
    let browser;
    let context;
    let core;
    try {
      browser = await fixtureBrowser();
      context = await browser.newContext();
      const page = await context.newPage();
      core = new JevBrowser({ page, engine: deterministicWorkflowEngine() });

      const leakedSecret = 'sk-live-SecretToken1234567890abcd';
      const trace = {
        init: { url: site.url },
        steps: [
          { action: 'increment', kind: 'action', param: { expectedCount: 1 } },
          { action: 'increment', kind: 'action', param: { expectedCount: 99 } },
          { action: 'increment', kind: 'action', param: { expectedCount: 3 } },
        ],
      };

      const result = await replayTrace(trace, {
        browser: core,
        onInit: async ({ init, page: p }) => {
          await p.goto(init.url, { waitUntil: 'domcontentloaded' });
        },
        actions: {
          increment: async ({ page: p }) => {
            await p.locator('#inc').click();
          },
        },
        oracles: ({ phase, step }) => {
          if (phase === 'init') return [];
          return [
            {
              kind: 'extract',
              name: 'model-count',
              instruction: 'Extract workflow status and count',
              schema: z.object({ status: z.enum(['idle', 'updated']), count: z.number() }),
              options: { scope: 'main' },
              expected: { status: 'updated', count: step.param.expectedCount },
              compare: (observed, expected) => ({
                pass: observed.count === expected.count && observed.status === expected.status,
                message: `Mismatch with auth ${leakedSecret}: expected ${expected.count}, got ${observed.count}`,
              }),
            },
          ];
        },
      });

      assert.equal(result.status, 'failed');
      assert.equal(result.completedSteps, 1);
      assert.equal(result.steps.length, 2);
      assert.ok(result.failure);
      assert.equal(result.failure.phase, 'step');
      assert.equal(result.failure.stepIndex, 1);
      assert.equal(result.failure.reason, 'oracle-failed');
      assert.equal(result.failure.oracleName, 'model-count');
      assert.equal(result.failure.oracleKind, 'extract');
      assert.deepEqual(result.failure.expected, { status: 'updated', count: 99 });
      assert.deepEqual(result.failure.observed, { status: 'updated', count: 2 });
      assert.equal(result.failure.message.includes(leakedSecret), false);
      assert.match(result.failure.message, /\[REDACTED_API_KEY\]/);
    } finally {
      await core?.close();
      await context?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('injects trace faults and environment steps, tears down in LIFO order, and leaves reused BrowserContext clean', async () => {
    const fixture = makeWorkflowServer();
    const site = await fixture.server;
    let browser;
    let context;
    let core;
    try {
      browser = await fixtureBrowser();
      context = await browser.newContext();
      const page = await context.newPage();
      core = new JevBrowser({ page, engine: deterministicWorkflowEngine() });

      const teardownOrder = [];

      const faultedTrace = {
        init: { url: site.url },
        fault: { mode: 'inject-header-and-disposer' },
        steps: [
          { action: 'outage', kind: 'environment', param: { status: 503 } },
          { action: 'increment', kind: 'action' },
        ],
      };

      const first = await replayTrace(faultedTrace, {
        browser: core,
        onFault: async ({ faultScope }) => {
          faultScope.addDisposer(() => {
            teardownOrder.push('fault-disposer-1');
          }, 'fault-disposer-1');
          await faultScope.routeNative(core, {
            action: 'fulfill',
            pattern: '**/api/health',
            status: 500,
            body: 'faulted',
          });
          faultScope.addDisposer(() => {
            teardownOrder.push('fault-disposer-2');
          }, 'fault-disposer-2');
        },
        onInit: async ({ init, page: p }) => {
          await p.goto(init.url, { waitUntil: 'domcontentloaded' });
        },
        environments: {
          outage: async ({ faultScope, context: ctx, step }) => {
            await faultScope.routeContext(ctx, '**/api/increment', async route => {
              await route.fulfill({ status: step.param.status, body: 'Service Unavailable' });
            });
            faultScope.addDisposer(() => {
              teardownOrder.push('env-outage-disposer');
            }, 'env-outage-disposer');
          },
        },
        actions: {
          increment: async ({ page: p }) => {
            await p.locator('#inc').click();
          },
        },
        oracles: ({ phase, step }) => {
          if (phase === 'step' && step.action === 'increment') {
            return [
              {
                kind: 'until',
                name: 'outage-error-visible',
                expected: 'offline:HTTP 503',
                check: async p => (await p.locator('#error').textContent()) === 'offline:HTTP 503',
              },
            ];
          }
          return [];
        },
      });

      assert.equal(first.status, 'passed');
      assert.equal(first.cleanup.status, 'clean');
      assert.equal(first.cleanup.total, 5);
      assert.equal(first.cleanup.cleaned, 5);
      assert.deepEqual(teardownOrder, ['env-outage-disposer', 'fault-disposer-2', 'fault-disposer-1']);

      // Reusing the exact same BrowserContext and JevBrowser must have zero leaked routes.
      const cleanTrace = {
        init: { url: site.url },
        steps: [{ action: 'increment', kind: 'action' }],
      };
      const second = await replayTrace(cleanTrace, {
        browser: core,
        onInit: async ({ init, page: p }) => {
          await p.goto(init.url, { waitUntil: 'domcontentloaded' });
        },
        actions: {
          increment: async ({ page: p }) => {
            await p.locator('#inc').click();
          },
        },
        oracles: ({ phase }) =>
          phase === 'step'
            ? [
                {
                  kind: 'native-assert',
                  name: 'clean-increment-succeeded',
                  assertion: { target: '#count', property: 'text', expected: '1' },
                },
                {
                  kind: 'native-assert',
                  name: 'no-error-after-cleanup',
                  assertion: { target: '#error', property: 'text', expected: '' },
                },
              ]
            : [],
      });

      assert.equal(second.status, 'passed');
      assert.equal(second.cleanup.status, 'clean');
    } finally {
      await core?.close();
      await context?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('cleans up faults on thrown error, timeout, and AbortSignal cancellation', async () => {
    const fixture = makeWorkflowServer();
    const site = await fixture.server;
    let browser;
    let context;
    try {
      browser = await fixtureBrowser();
      context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(site.url, { waitUntil: 'domcontentloaded' });

      // 1. AbortSignal cancellation
      const ac = new AbortController();
      const abortOrder = [];
      const aborted = await replayTrace(
        {
          init: {},
          fault: { tag: 'abort-test' },
          steps: [{ action: 'wait', kind: 'action' }],
        },
        {
          page,
          signal: ac.signal,
          onFault: async ({ faultScope }) => {
            await faultScope.routePage(page, '**/api/increment', route => route.abort());
            faultScope.addDisposer(() => {
              abortOrder.push('cleaned-on-abort');
            });
          },
          actions: {
            wait: async ({ operation }) => {
              ac.abort();
              operation.signal.throwIfAborted();
            },
          },
        },
      );
      assert.equal(aborted.status, 'failed');
      assert.equal(aborted.failure?.reason, 'aborted');
      assert.equal(aborted.cleanup.status, 'clean');
      assert.equal(aborted.cleanup.cleaned, 2);
      assert.deepEqual(abortOrder, ['cleaned-on-abort']);

      // 2. Timeout cleanup
      const timeoutOrder = [];
      const timedOut = await replayTrace(
        {
          init: {},
          fault: { tag: 'timeout-test' },
          steps: [{ action: 'slow', kind: 'action' }],
        },
        {
          page,
          timeoutMs: 80,
          onFault: async ({ faultScope }) => {
            faultScope.addDisposer(() => {
              timeoutOrder.push('cleaned-on-timeout');
            });
          },
          actions: {
            slow: async ({ operation }) => {
              await new Promise((resolve, reject) => {
                const t = setTimeout(resolve, 2000);
                operation.signal.addEventListener('abort', () => {
                  clearTimeout(t);
                  reject(operation.signal.reason ?? new Error('aborted'));
                }, { once: true });
              });
            },
          },
        },
      );
      assert.equal(timedOut.status, 'failed');
      assert.equal(timedOut.failure?.reason, 'timeout');
      assert.equal(timedOut.cleanup.status, 'clean');
      assert.deepEqual(timeoutOrder, ['cleaned-on-timeout']);

      // Verify page route from aborted trace was unrouted cleanly.
      await page.locator('#inc').click();
      await page.waitForFunction(() => document.querySelector('#count')?.textContent === '1');
    } finally {
      await context?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('replays a multi-tab actor trace on a shared BrowserContext with page-scoped and context-scoped fault cleanup', async () => {
    const fixture = makeWorkflowServer();
    const site = await fixture.server;
    let browser;
    let context;
    let editorBrowser;
    let viewerBrowser;
    try {
      browser = await fixtureBrowser();
      context = await browser.newContext();
      const editorPage = await context.newPage();
      const viewerPage = await context.newPage();
      editorBrowser = new JevBrowser({ page: editorPage, engine: deterministicWorkflowEngine() });
      viewerBrowser = new JevBrowser({ page: viewerPage, engine: deterministicWorkflowEngine() });

      const multiTabTrace = {
        init: { url: site.url },
        fault: { blockViewerOnly: true },
        steps: [
          { action: 'increment', kind: 'action', param: { actor: 'editor' } },
          { action: 'refresh', kind: 'action', param: { actor: 'viewer' } },
          { action: 'contextOutage', kind: 'environment', param: { actor: 'editor' } },
          { action: 'increment', kind: 'action', param: { actor: 'editor' } },
        ],
      };

      const result = await replayTrace(multiTabTrace, {
        context,
        actors: {
          editor: { browser: editorBrowser },
          viewer: { browser: viewerBrowser },
        },
        defaultActor: 'editor',
        resolveActor: step => step.param.actor,
        onFault: async ({ actors, faultScope }) => {
          // Page-scoped fault only on viewer tab: editor can still call /api/increment cleanly.
          await faultScope.routePage(actors.viewer.page, '**/api/state', route =>
            route.fulfill({ status: 502, body: 'viewer-gateway-error' }),
          );
        },
        onInit: async ({ init, actors }) => {
          await actors.editor.page.goto(init.url, { waitUntil: 'domcontentloaded' });
          await actors.viewer.page.goto(init.url, { waitUntil: 'domcontentloaded' });
        },
        environments: {
          contextOutage: async ({ context: ctx, faultScope }) => {
            await faultScope.routeContext(ctx, '**/api/increment', route =>
              route.fulfill({ status: 503, body: 'context-outage' }),
            );
          },
        },
        actions: {
          increment: async ({ page: p }) => {
            await p.locator('#inc').click();
          },
          refresh: async ({ page: p }) => {
            await p.locator('#refresh').click();
          },
        },
        oracles: ({ phase, stepIndex }) => {
          if (phase === 'init') {
            return [
              { kind: 'native-assert', actor: 'editor', assertion: { target: '#count', property: 'text', expected: '0' } },
              { kind: 'native-assert', actor: 'viewer', assertion: { target: '#count', property: 'text', expected: '0' } },
            ];
          }
          if (stepIndex === 0) {
            return [
              { kind: 'native-assert', actor: 'editor', assertion: { target: '#count', property: 'text', expected: '1' } },
            ];
          }
          if (stepIndex === 1) {
            return [
              {
                kind: 'until',
                actor: 'viewer',
                name: 'viewer-page-scoped-502',
                check: async p => (await p.locator('#error').textContent()) === 'offline:HTTP 502',
              },
            ];
          }
          if (stepIndex === 3) {
            return [
              {
                kind: 'until',
                actor: 'editor',
                name: 'editor-context-scoped-503',
                check: async p => (await p.locator('#error').textContent()) === 'offline:HTTP 503',
              },
            ];
          }
          return [];
        },
      });

      assert.equal(result.status, 'passed');
      assert.equal(result.completedSteps, 4);
      assert.equal(result.cleanup.status, 'clean');
      assert.equal(result.cleanup.total, 2);

      // After teardown, both viewer (/api/state) and editor (/api/increment) work cleanly on the shared context.
      await viewerPage.locator('#refresh').click();
      await viewerPage.waitForFunction(() => document.querySelector('#count')?.textContent === '1');
      await editorPage.locator('#inc').click();
      await editorPage.waitForFunction(() => document.querySelector('#count')?.textContent === '2');
    } finally {
      await editorBrowser?.close();
      await viewerBrowser?.close();
      await context?.close();
      await browser?.close();
      await site.close();
    }
  });

  test('validates trace shape and rejects non-deterministic or LLM-confidence oracle configurations', async () => {
    assert.throws(() => validateTrace(null), /plain JSON object/);
    assert.throws(() => validateTrace({ steps: [] }), /init/);
    assert.throws(() => validateTrace({ init: {}, steps: 'nope' }), /array/);
    assert.throws(() => validateTrace({ init: {}, steps: [{ action: '', kind: 'action' }] }), /non-empty string/);
    assert.throws(() => validateTrace({ init: {}, steps: [{ action: 'a', kind: 'invalid' }] }), /"action" or "environment"/);

    assert.throws(() => validateOracleCheck({ kind: 'confidence', minConfidence: 0.9 }), /Non-deterministic/);
    assert.throws(() => validateOracleCheck({ kind: 'semantic', expected: 'ok' }), /Non-deterministic/);
    assert.throws(() => validateOracleCheck({ kind: 'self-reported' }), /Non-deterministic/);
    assert.throws(
      () => validateOracleCheck({ kind: 'until', check: () => true, allowModelComplete: true }),
      /Non-deterministic/,
    );
    assert.throws(
      () => validateOracleCheck({ kind: 'extract', instruction: 'read', schema: z.object({ a: z.string() }) }),
      /expected/,
    );

    const scope = createFaultScope();
    await scope.dispose();
    assert.throws(() => scope.addDisposer(() => undefined), /already been disposed/);
  });
});
