import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { JevBrowser } from '../dist/index.js';
import { capture, captureRegions, verifyTarget } from '../dist/observation.js';
import { matchSemanticElement } from '../dist/trajectory.js';
import { engine, fixtureBrowser, httpServer } from './helpers.mjs';

let browser;
let server;

before(async () => {
  browser = await fixtureBrowser();
  server = await httpServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (path === '/single-modal') {
      res.end(`<!doctype html><html><body>
        <main>
          <form aria-label="Background Order Form">
            <p>Total due: $100</p>
            <button id="bg-confirm" type="button" onclick="window.__bgClicks = (window.__bgClicks || 0) + 1">Confirm</button>
            <button id="bg-delete" type="button">Delete Account</button>
          </form>
        </main>
        <dialog id="confirm-dialog" aria-label="Confirm Order Modal">
          <h2>Confirm Order</h2>
          <p>Proceed with order?</p>
          <button id="modal-confirm" type="button" onclick="window.__modalConfirmed = true; this.closest('dialog').close()">Confirm</button>
          <button id="modal-cancel" type="button" onclick="this.closest('dialog').close()">Cancel</button>
        </dialog>
      </body></html>`);
      return;
    }
    if (path === '/nested-modal') {
      res.end(`<!doctype html><html><body>
        <main><button id="bg-btn" type="button">Confirm</button></main>
        <dialog id="outer-dialog" aria-label="Outer Modal">
          <p>Outer step</p>
          <button id="outer-confirm" type="button">Outer Confirm</button>
          <dialog id="inner-dialog" aria-label="Inner Modal">
            <p>Inner step</p>
            <button id="inner-confirm" type="button" onclick="this.closest('dialog').close()">Inner Confirm</button>
          </dialog>
        </dialog>
      </body></html>`);
      return;
    }
    if (path === '/stacked-reverse') {
      res.end(`<!doctype html><html><body>
        <main><button id="bg-btn" type="button">Background Action</button></main>
        <dialog id="first-dialog" aria-label="First Dialog" style="position:fixed;top:16px;left:16px;width:220px;height:120px">
          <button id="first-btn" type="button">First Confirm</button>
        </dialog>
        <dialog id="second-dialog" aria-label="Second Dialog" style="position:fixed;bottom:16px;right:16px;width:220px;height:120px">
          <button id="second-btn" type="button">Second Confirm</button>
        </dialog>
      </body></html>`);
      return;
    }
    if (path === '/shadow-modal') {
      res.end(`<!doctype html><html><body>
        <form aria-label="Light Background Form">
          <button id="light-bg" type="button">Background Action</button>
        </form>
        <div id="shadow-host"><button id="slotted-cancel" type="button">Slotted Cancel</button></div>
        <script>
          const host = document.getElementById('shadow-host');
          const shadow = host.attachShadow({ mode: 'open' });
          shadow.innerHTML = '<dialog id="shadow-dialog" aria-label="Shadow Modal"><p>Shadow Prompt</p><button id="shadow-confirm" type="button">Shadow Confirm</button><slot></slot></dialog>';
        </script>
      </body></html>`);
      return;
    }
    if (path === '/non-modal') {
      res.end(`<!doctype html><html><body>
        <form aria-label="Main Form">
          <button id="bg-save" type="button">Background Save</button>
        </form>
        <dialog id="banner-dialog" aria-label="Info Banner">
          <p>Non-modal notice</p>
          <button id="banner-dismiss" type="button">Dismiss Notice</button>
        </dialog>
      </body></html>`);
      return;
    }
    if (path === '/sticky-region-modal') {
      const links = Array.from({ length: 320 }, (_, i) => `<a href="#ref-${i}">Reference ${i}</a>`).join('');
      res.end(`<!doctype html><html><body>
        <nav aria-label="Reference Links">${links}</nav>
        <form id="order-form" aria-label="Order Form" onsubmit="event.preventDefault(); document.getElementById('final-modal').showModal();">
          <label for="email">Email</label>
          <input id="email" name="email" type="email" required />
          <button id="open-confirm" type="submit">Submit Order</button>
        </form>
        <div id="status" role="status"></div>
        <dialog id="final-modal" aria-label="Final Confirmation">
          <h2>Confirm Submission</h2>
          <button id="confirm-order" type="button" onclick="document.getElementById('status').textContent = 'Order confirmed for ' + document.getElementById('email').value; document.getElementById('final-modal').close();">Confirm Order</button>
        </dialog>
      </body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
});

after(async () => {
  await server?.close();
  await browser?.close();
});

test('single showModal() excludes background controls, text, regions, resolves matchSemanticElement, and acts without TARGET_OBSCURED', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const decider = engine(() => candidate => candidate && typeof candidate === 'object' && candidate.target?.name === 'Confirm');
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await context.close(); });

  await page.goto(`${server.url}/single-modal`);
  await page.evaluate(() => document.getElementById('confirm-dialog').showModal());

  const snap = await core.snapshot();
  const buttonNames = snap.elements.map(e => e.name);
  assert.deepEqual(buttonNames, ['Confirm', 'Cancel']);
  assert.equal(snap.texts.some(entry => entry.text.includes('$100')), false, 'background $100 text must not leak');
  assert.equal(snap.elements.some(e => e.name === 'Delete Account'), false, 'background Delete Account must not leak');

  const regions = await captureRegions(page);
  t.after(async () => { await regions.dispose(); });
  assert.equal(regions.data.some(r => r.name === 'Background Order Form'), false, 'background form region must not leak');
  assert.equal(regions.data.some(r => r.name === 'Confirm Order Modal'), true, 'modal region must be exposed');

  const matched = matchSemanticElement(snap, { frame: 0, role: 'button', name: 'Confirm', tag: 'button' });
  assert.ok(matched, 'matchSemanticElement must resolve Confirm unambiguously');
  assert.equal(matched.name, 'Confirm');

  const acted = await core.act('Click Confirm');
  assert.equal(acted.status, 'executed');
  assert.equal(await page.evaluate(() => Boolean(window.__modalConfirmed)), true);
  assert.equal(await page.evaluate(() => window.__bgClicks ?? 0), 0);
});

test('verifyTarget() rejects a previously captured background ref with STALE_TARGET once showModal() opens', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  t.after(async () => { await context.close(); });

  await page.goto(`${server.url}/single-modal`);
  const before = await capture(page, { maxElements: 100, maxTexts: 100 });
  t.after(async () => { await before.dispose(); });
  const bgDeleteInfo = before.data.elements.find(e => e.name === 'Delete Account');
  assert.ok(bgDeleteInfo);
  const bgRef = before.refs.get(bgDeleteInfo.id);
  assert.ok(bgRef);

  await verifyTarget(bgRef);
  await page.evaluate(() => document.getElementById('confirm-dialog').showModal());
  await assert.rejects(verifyTarget(bgRef), { code: 'STALE_TARGET' });
});

test('nested and reverse-stacked showModal() dialogs expose only the topmost modal and restore parent on close', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); });

  // Nested showModal()
  await page.goto(`${server.url}/nested-modal`);
  await page.evaluate(() => {
    document.getElementById('outer-dialog').showModal();
    document.getElementById('inner-dialog').showModal();
  });
  const innerSnap = await core.snapshot();
  assert.deepEqual(innerSnap.elements.map(e => e.name), ['Inner Confirm']);

  await page.evaluate(() => document.getElementById('inner-dialog').close());
  const outerSnap = await core.snapshot();
  assert.deepEqual(outerSnap.elements.map(e => e.name), ['Outer Confirm']);

  await page.evaluate(() => document.getElementById('outer-dialog').close());
  const bgSnap = await core.snapshot();
  assert.deepEqual(bgSnap.elements.map(e => e.name), ['Confirm']);

  // Reverse DOM order stacked showModal() with blurred focus
  await page.goto(`${server.url}/stacked-reverse`);
  await page.evaluate(() => {
    document.getElementById('second-dialog').showModal();
    document.getElementById('first-dialog').showModal();
    document.getElementById('first-btn').blur();
  });
  const reverseSnap = await core.snapshot();
  assert.deepEqual(reverseSnap.elements.map(e => e.name), ['First Confirm']);
});

test('shadow DOM modal host hides light-DOM background while exposing shadow and slotted modal controls', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); });

  await page.goto(`${server.url}/shadow-modal`);
  await page.evaluate(() => {
    document.getElementById('shadow-host').shadowRoot.getElementById('shadow-dialog').showModal();
  });

  const snap = await core.snapshot();
  const names = snap.elements.map(e => e.name);
  assert.equal(names.includes('Shadow Confirm'), true);
  assert.equal(names.includes('Slotted Cancel'), true);
  assert.equal(names.includes('Background Action'), false);

  const regions = await captureRegions(page);
  t.after(async () => { await regions.dispose(); });
  assert.equal(regions.data.some(r => r.name === 'Light Background Form'), false);
  assert.equal(regions.data.some(r => r.name === 'Shadow Modal'), true);
});

test('non-modal <dialog open> opened via show() preserves background controls and regions', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); });

  await page.goto(`${server.url}/non-modal`);
  await page.evaluate(() => document.getElementById('banner-dialog').show());

  const snap = await core.snapshot();
  const names = snap.elements.map(e => e.name);
  assert.equal(names.includes('Background Save'), true);
  assert.equal(names.includes('Dismiss Notice'), true);

  const regions = await captureRegions(page);
  t.after(async () => { await regions.dispose(); });
  assert.equal(regions.data.some(r => r.name === 'Main Form'), true);
});

test('multi-step run() clears sticky background region when showModal() opens and completes inside the modal', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const decider = engine((question, request, name) => {
    if (name === 'region') {
      return candidate => candidate && typeof candidate === 'object' && candidate.name === 'Order Form';
    }
    if (name.startsWith('bind_')) {
      const target = request.state.page.elements.find(e => e.fillable);
      return target && Object.hasOwn(question.criteria, target.id) ? target.id : '__none__';
    }
    if (name.startsWith('effect_')) {
      const actionId = name.slice('effect_'.length);
      const targetName = request.state.actions?.[actionId]?.target?.name;
      return targetName === 'Confirm Order' ? 'commit' : 'advance';
    }
    if (name === 'action') {
      return candidate =>
        candidate &&
        typeof candidate === 'object' &&
        (candidate.target?.name === 'Submit Order' || candidate.target?.name === 'Confirm Order');
    }
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await context.close(); });

  await page.goto(`${server.url}/sticky-region-modal`);
  const before = await core.snapshot();
  assert.equal(before.truncatedElements, true, 'page must be crowded to trigger sticky region selection');

  const result = await core.run('Enter the email, submit the order, and confirm in the modal.', {
    values: { email: 'modal@example.invalid' },
    until: async p => (await p.locator('#status').textContent())?.includes('Order confirmed for modal@example.invalid') ?? false,
  });

  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(result.regions?.length, 1, 'should have selected the crowded Order Form sticky region');
  assert.equal(await page.locator('#status').textContent(), 'Order confirmed for modal@example.invalid');
});
