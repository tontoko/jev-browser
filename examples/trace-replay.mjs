import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import {
  ActorSessionPool,
  createFaultScope,
  formatTraceFailure,
  parseTrace,
  replayTrace,
} from '@tontoko/jev-browser/trace';

const server = createServer((req, res) => {
  if (req.url === '/api/status') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ mode: 'live' }));
    return;
  }
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html>
    <h1 id="count" data-status="idle">0</h1>
    <p id="mode">live</p>
    <button id="inc">+1</button>
    <button id="check">Check</button>
    <script>
      let count = 0;
      document.getElementById('inc').addEventListener('click', () => {
        count += 1;
        const h1 = document.getElementById('count');
        h1.textContent = String(count);
        h1.dataset.status = 'updated';
      });
      document.getElementById('check').addEventListener('click', async () => {
        const res = await fetch('/api/status');
        const body = await res.json();
        document.getElementById('mode').textContent = body.mode;
      });
    </script>`);
});

await new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(undefined));
});

const address = server.address();
assert.ok(address && typeof address === 'object', 'Expected TCP server address');
const baseUrl = `http://127.0.0.1:${address.port}`;

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const pool = new ActorSessionPool({
  mode: 'shared-context',
  context,
  defaultActorId: 'editor',
});
const standaloneFaultScope = createFaultScope();

try {
  const editor = await pool.acquire('editor');
  await editor.page.goto(baseUrl);

  // Demonstrate standalone TraceFaultScope route interception + LIFO teardown.
  await standaloneFaultScope.routePage(editor.page, `${baseUrl}/api/status`, async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ mode: 'degraded' }),
    });
  });
  await editor.page.locator('#check').click();
  await editor.page.waitForFunction(() => document.getElementById('mode')?.textContent === 'degraded');
  const standaloneCleanup = await standaloneFaultScope.dispose();
  assert.equal(standaloneCleanup.status, 'clean');
  assert.equal(standaloneCleanup.cleaned, 1);

  // Validate a plain JSON state-machine trace and replay it with ActorSessionPool.
  const trace = parseTrace({
    init: { count: 0, status: 'idle', mode: 'degraded' },
    fault: 'restore-live-status',
    steps: [
      { action: 'increment', kind: 'action', actor: 'editor', state: { count: 1, status: 'updated', mode: 'degraded' } },
      { action: 'refresh-mode', kind: 'environment', actor: 'editor', state: { count: 1, status: 'updated', mode: 'live' } },
    ],
  });

  let faultCleaned = false;
  const result = await replayTrace(trace, {
    actorPool: pool,
    defaultActor: 'editor',
    faults: {
      'restore-live-status': ({ faultScope }) => {
        faultScope.addDisposer(() => {
          faultCleaned = true;
        }, 'restore-live-status');
      },
    },
    actions: {
      increment: async ({ page }) => {
        await page.locator('#inc').click();
      },
    },
    environment: {
      'refresh-mode': async ({ page }) => {
        assert.ok(page, 'Expected resolved actor page for environment step');
        await page.locator('#check').click();
        await page.waitForFunction(() => document.getElementById('mode')?.textContent === 'live');
      },
    },
    observe: async ({ page }) => {
      assert.ok(page, 'Expected resolved actor page for observe oracle');
      return {
        count: Number(await page.locator('#count').textContent()),
        status: await page.locator('#count').getAttribute('data-status'),
        mode: await page.locator('#mode').textContent(),
      };
    },
  });

  if (!result.ok) {
    throw new Error(formatTraceFailure(result.failure));
  }

  assert.equal(result.completedSteps.length, 2);
  assert.equal(result.cleanupCount, 1);
  assert.equal(faultCleaned, true);

  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        completedSteps: result.completedSteps.length,
        cleanupCount: result.cleanupCount,
        actors: pool.actorIds(),
      },
      null,
      2,
    ),
  );
} finally {
  await standaloneFaultScope.dispose();
  await pool.close();
  await context.close();
  await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => {
    server.close(() => resolve(undefined));
  });
}
