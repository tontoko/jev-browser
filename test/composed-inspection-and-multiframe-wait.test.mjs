import test from 'node:test';
import assert from 'node:assert/strict';
import { JevBrowser } from '../dist/index.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

async function setupBrowser(t) {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });
  return { page, core };
}

test('readPage extracts headings and text across light DOM, nested open Shadow DOM, slots, and nested iframes', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/inner') {
      res.end(`
        <!doctype html><html><head><title>Inner Frame</title></head><body>
          <main>
            <h3>Deep Nested Frame Heading</h3>
            <p>Nested iframe visible text.</p>
            <p style="display:none">Hidden nested text</p>
          </main>
        </body></html>
      `);
      return;
    }
    if (req.url === '/child') {
      res.end(`
        <!doctype html><html><head><title>Child Frame</title></head><body>
          <nav>Child Nav Noise</nav>
          <main>
            <h2>Child Frame Heading</h2>
            <p>Child iframe paragraph text.</p>
            <iframe src="/inner" width="400" height="120"></iframe>
          </main>
        </body></html>
      `);
      return;
    }
    res.end(`
      <!doctype html><html><head><title>Composed App</title></head><body>
        <nav>Top Nav Noise</nav>
        <main>
          <h1>Main Light Heading</h1>
          <p>Main light paragraph.</p>
          <div id="outer-host">
            <span slot="card-title">Slotted Shadow Heading</span>
            <p>Projected slot body text.</p>
          </div>
          <div id="closed-host"></div>
          <iframe src="/child" width="500" height="240"></iframe>
        </main>
        <footer>Footer Noise</footer>
        <script>
          const outer = document.getElementById('outer-host');
          const outerRoot = outer.attachShadow({ mode: 'open' });
          outerRoot.innerHTML = \`
            <section>
              <h2><slot name="card-title"></slot></h2>
              <p>Outer shadow body text.</p>
              <p style="display:none">Hidden shadow text</p>
              <div id="inner-host"></div>
              <div class="projected"><slot></slot></div>
            </section>
          \`;
          const inner = outerRoot.getElementById('inner-host');
          const innerRoot = inner.attachShadow({ mode: 'open' });
          innerRoot.innerHTML = '<h3>Nested Open Shadow Heading</h3><p>Nested shadow paragraph.</p>';

          const closed = document.getElementById('closed-host');
          const closedRoot = closed.attachShadow({ mode: 'closed' });
          closedRoot.innerHTML = '<h2>Closed Shadow Secret</h2><p>Must not be read.</p>';
        </script>
      </body></html>
    `);
  });
  t.after(() => server.close());

  const { core } = await setupBrowser(t);
  await core.goto(server.url);
  await core.native({ command: 'wait_for', text: 'Nested iframe visible text.' }, { timeoutMs: 5000 });

  const full = await core.readPage();
  assert.equal(full.title, 'Composed App');
  assert.ok(full.headings.includes('Main Light Heading'));
  assert.ok(full.headings.includes('Slotted Shadow Heading'));
  assert.ok(full.headings.includes('Nested Open Shadow Heading'));
  assert.ok(full.headings.includes('Child Frame Heading'));
  assert.ok(full.headings.includes('Deep Nested Frame Heading'));
  assert.ok(!full.headings.includes('Closed Shadow Secret'));

  assert.match(full.text, /Main light paragraph\./);
  assert.match(full.text, /Outer shadow body text\./);
  assert.match(full.text, /Nested shadow paragraph\./);
  assert.match(full.text, /Projected slot body text\./);
  assert.match(full.text, /Child iframe paragraph text\./);
  assert.match(full.text, /Nested iframe visible text\./);
  assert.ok(!full.text.includes('Top Nav Noise'));
  assert.ok(!full.text.includes('Child Nav Noise'));
  assert.ok(!full.text.includes('Footer Noise'));
  assert.ok(!full.text.includes('Hidden shadow text'));
  assert.ok(!full.text.includes('Hidden nested text'));
  assert.ok(!full.text.includes('Closed Shadow Secret'));

  const truncated = await core.readPage({ maxChars: 200 });
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text.length, 200);
  assert.equal(truncated.length, full.length);
});

test('diagnose aggregates shadow DOM and iframe counts, modals, headings, and deepest activeElement', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/frame') {
      res.end(`
        <!doctype html><html><body>
          <h2>Iframe Settings</h2>
          <form id="iframe-form">
            <div id="iframe-shadow-host"></div>
            <button type="submit">Save Frame</button>
            <a href="/help">Frame Help</a>
          </form>
          <dialog open aria-label="Iframe Confirm Dialog">Confirm iframe changes</dialog>
          <script>
            const host = document.getElementById('iframe-shadow-host');
            const root = host.attachShadow({ mode: 'open' });
            root.innerHTML = '<input id="deep-iframe-input" name="deep_code" aria-label="Deep Code" />';
          </script>
        </body></html>
      `);
      return;
    }
    res.end(`
      <!doctype html><html><head><title>Diagnose Composed</title></head><body>
        <div id="app-shadow"></div>
        <iframe id="child-frame" src="/frame" width="500" height="240"></iframe>
        <script>
          const host = document.getElementById('app-shadow');
          const root = host.attachShadow({ mode: 'open' });
          root.innerHTML = \`
            <h1>Shadow Dashboard</h1>
            <form id="shadow-form">
              <input id="shadow-email" name="shadow_email" aria-label="Shadow Email" />
              <button type="button">Shadow Action</button>
              <a href="/docs">Shadow Docs</a>
            </form>
            <div role="dialog" aria-modal="true" aria-label="Shadow Alert Modal">Shadow modal text</div>
          \`;
        </script>
      </body></html>
    `);
  });
  t.after(() => server.close());

  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  await core.native({ command: 'wait_for', text: 'Iframe Settings' }, { timeoutMs: 5000 });

  // Focus input inside main-frame open Shadow DOM
  await page.evaluate(() => {
    document.getElementById('app-shadow').shadowRoot.getElementById('shadow-email').focus();
  });
  const shadowDiag = await core.diagnose();
  assert.equal(shadowDiag.counts.frames, 2);
  assert.equal(shadowDiag.counts.forms, 2);
  assert.equal(shadowDiag.counts.inputs, 2);
  assert.equal(shadowDiag.counts.buttons, 2);
  assert.equal(shadowDiag.counts.links, 2);
  assert.equal(shadowDiag.counts.iframes, 1);
  assert.equal(shadowDiag.counts.dialogs, 2);
  assert.ok(shadowDiag.modals.includes('Shadow Alert Modal'));
  assert.ok(shadowDiag.modals.includes('Iframe Confirm Dialog'));
  assert.ok(shadowDiag.headings.includes('Shadow Dashboard'));
  assert.ok(shadowDiag.headings.includes('Iframe Settings'));
  assert.deepEqual(shadowDiag.activeElement, {
    tag: 'input',
    id: 'shadow-email',
    role: '',
    name: 'Shadow Email',
  });

  // Focus input inside child iframe's open Shadow DOM
  const childFrame = page.frames().find(f => f.url().endsWith('/frame'));
  assert.ok(childFrame, 'child frame must be attached');
  await childFrame.locator('#deep-iframe-input').focus();

  const iframeDiag = await core.diagnose();
  assert.deepEqual(iframeDiag.activeElement, {
    tag: 'input',
    id: 'deep-iframe-input',
    role: '',
    name: 'Deep Code',
  });
});

test('takeScreenshot annotate includes child iframe controls, filters off-viewport boxes, supports fullPage, and cleans up overlay', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/widget') {
      res.end(`
        <!doctype html><html><body style="margin:0;padding:16px;background:#eef6ff;font-family:sans-serif">
          <button id="iframe-btn" style="padding:10px 18px">Iframe Submit</button>
          <input id="iframe-input" aria-label="Iframe Field" style="margin-left:12px;padding:8px" />
        </body></html>
      `);
      return;
    }
    res.end(`
      <!doctype html><html><body style="margin:0;padding:24px;font-family:sans-serif">
        <button id="main-btn" style="padding:10px 18px;margin-bottom:16px">Main Action</button>
        <div>
          <iframe src="/widget" width="460" height="100" style="border:2px solid #2b6cb0;display:block"></iframe>
        </div>
        <div style="height:1200px"></div>
        <button id="below-fold-btn" style="padding:10px 18px">Below Fold Action</button>
      </body></html>
    `);
  });
  t.after(() => server.close());

  const { page, core } = await setupBrowser(t);
  await core.goto(server.url);
  await core.native({ command: 'wait_for', text: 'Iframe Submit' }, { timeoutMs: 5000 });

  const viewportShot = await core.takeScreenshot({ annotate: true, type: 'png' });
  assert.ok(typeof viewportShot.data === 'string' && viewportShot.data.length > 100);
  const viewportNames = viewportShot.annotations.map(a => a.name);
  assert.ok(viewportNames.includes('Main Action'));
  assert.ok(viewportNames.includes('Iframe Submit'));
  assert.ok(viewportNames.includes('Iframe Field'));
  assert.ok(!viewportNames.includes('Below Fold Action'), 'off-viewport control must be excluded from viewport annotations');

  const overlayAfterViewport = await page.evaluate(() => Boolean(document.getElementById('__jev_som_overlay')));
  assert.equal(overlayAfterViewport, false);

  const fullShot = await core.takeScreenshot({ annotate: true, fullPage: true, type: 'png' });
  const fullNames = fullShot.annotations.map(a => a.name);
  assert.ok(fullNames.includes('Main Action'));
  assert.ok(fullNames.includes('Iframe Submit'));
  assert.ok(fullNames.includes('Below Fold Action'), 'fullPage capture must include below-the-fold controls');

  const overlayAfterFull = await page.evaluate(() => Boolean(document.getElementById('__jev_som_overlay')));
  assert.equal(overlayAfterFull, false);
});

test('native wait_for resolves iframe text, textGone, and target with and without explicit frame index', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/async-frame') {
      res.end(`
        <!doctype html><html><body>
          <div id="loading">Frame Loading...</div>
          <div id="status"></div>
          <script>
            setTimeout(() => {
              document.getElementById('loading').remove();
              const el = document.createElement('p');
              el.id = 'frame-ready';
              el.textContent = 'Frame Ready Now';
              document.getElementById('status').appendChild(el);
            }, 150);
          </script>
        </body></html>
      `);
      return;
    }
    res.end(`
      <!doctype html><html><body>
        <h1>Host Page</h1>
        <iframe src="/async-frame" width="400" height="120"></iframe>
      </body></html>
    `);
  });
  t.after(() => server.close());

  const { core } = await setupBrowser(t);
  await core.goto(server.url);

  // Without explicit frame index: wait across all attached frames
  const textRes = await core.native({ command: 'wait_for', text: 'Frame Ready Now' }, { timeoutMs: 3000 });
  assert.equal(textRes.status, 'complete');

  const goneRes = await core.native({ command: 'wait_for', textGone: 'Frame Loading...' }, { timeoutMs: 3000 });
  assert.equal(goneRes.status, 'complete');

  const targetRes = await core.native({ command: 'wait_for', target: '#frame-ready', state: 'visible' }, { timeoutMs: 3000 });
  assert.equal(targetRes.status, 'complete');

  const attachedRes = await core.native({ command: 'wait_for', target: '#frame-ready', state: 'attached' }, { timeoutMs: 3000 });
  assert.equal(attachedRes.status, 'complete');

  const detachedRes = await core.native({ command: 'wait_for', target: '#loading', state: 'detached' }, { timeoutMs: 3000 });
  assert.equal(detachedRes.status, 'complete');

  // With explicit frame index
  const framesRes = await core.native({ command: 'frames' });
  const child = framesRes.frames.find(f => f.url.endsWith('/async-frame'));
  assert.ok(child, 'child frame must be listed by frames');

  const explicitText = await core.native({ command: 'wait_for', text: 'Frame Ready Now', frame: child.index }, { timeoutMs: 3000 });
  assert.equal(explicitText.status, 'complete');

  const explicitTarget = await core.native({ command: 'wait_for', target: '#frame-ready', state: 'visible', frame: child.index }, { timeoutMs: 3000 });
  assert.equal(explicitTarget.status, 'complete');

  // Absent in main frame (frame: 0) must time out with TIMEOUT
  await assert.rejects(
    core.native({ command: 'wait_for', text: 'Frame Ready Now', frame: 0 }, { timeoutMs: 300 }),
    error => error.code === 'TIMEOUT' && error.retryable === true,
  );

  // Absent across all frames must time out with TIMEOUT
  await assert.rejects(
    core.native({ command: 'wait_for', text: 'Completely Absent Text' }, { timeoutMs: 300 }),
    error => error.code === 'TIMEOUT' && error.retryable === true,
  );

  // Out-of-range frame index fails with INVALID_ARGUMENT
  await assert.rejects(
    core.native({ command: 'wait_for', text: 'Frame Ready Now', frame: 99 }, { timeoutMs: 1000 }),
    { code: 'INVALID_ARGUMENT' },
  );
});
