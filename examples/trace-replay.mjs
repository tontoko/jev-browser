import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { JevBrowser } from '@tontoko/jev-browser';
import { formatTraceFailure, parseTrace, replayTrace } from '@tontoko/jev-browser/trace';

const html = `<!doctype html>
<html lang="en">
<body>
  <h1 id="status">idle</h1>
  <output id="count">0</output>
  <button id="inc" type="button">Increment</button>
  <button id="reset" type="button">Reset</button>
  <script>
    let count = 0;
    const status = document.querySelector('#status');
    const output = document.querySelector('#count');
    document.querySelector('#inc').addEventListener('click', () => {
      count += 1;
      output.textContent = String(count);
      status.textContent = count >= 2 ? 'ready' : 'active';
    });
    document.querySelector('#reset').addEventListener('click', () => {
      count = 0;
      output.textContent = '0';
      status.textContent = 'idle';
    });
  </script>
</body>
</html>`;

const server = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(html);
});

await new Promise(resolve => {
  server.listen(0, '127.0.0.1', () => resolve(undefined));
});

const address = server.address();
assert.ok(address && typeof address === 'object', 'Expected local fixture server address');
const url = `http://127.0.0.1:${address.port}/`;

/** @type {JevBrowser | undefined} */
let browser;
try {
  browser = await JevBrowser.launch();
  await browser.goto(url);

  const trace = parseTrace({
    init: { count: 0, status: 'idle' },
    steps: [
      { action: 'increment', kind: 'action', state: { count: 1, status: 'active' } },
      { action: 'increment', kind: 'action', state: { count: 2, status: 'ready' } },
      { action: 'reset', kind: 'action', state: { count: 0, status: 'idle' } },
    ],
  });

  const replay = await replayTrace(trace, {
    browser,
    actions: {
      increment: async ({ page }) => {
        await page.locator('#inc').click();
      },
      reset: async ({ page }) => {
        await page.locator('#reset').click();
      },
    },
    observe: async ({ page }) => {
      assert.ok(page, 'Expected active page in trace oracle');
      return {
        count: Number(await page.locator('#count').textContent()),
        status: await page.locator('#status').textContent(),
      };
    },
  });

  assert.equal(replay.ok, true, replay.ok ? undefined : formatTraceFailure(replay.failure));
  assert.equal(replay.completedSteps.length, trace.steps.length);
  console.log(JSON.stringify({ ok: replay.ok, steps: replay.completedSteps.length }));
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => {
    server.close(() => resolve(undefined));
  });
}
